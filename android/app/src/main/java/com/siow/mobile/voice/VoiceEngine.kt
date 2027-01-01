package com.siow.mobile.voice

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.core.content.ContextCompat
import com.siow.mobile.data.AtiService
import com.siow.mobile.data.FailureKind
import com.siow.mobile.data.IceCandidateBuffer
import com.siow.mobile.data.IceCandidateInit
import com.siow.mobile.data.IceServerConfig
import com.siow.mobile.data.ParsedPeerMediaReport
import com.siow.mobile.data.PeerMediaDiagnostics
import com.siow.mobile.data.PeerMediaEncryption
import com.siow.mobile.data.RtpCounters
import com.siow.mobile.data.StatsEntry
import com.siow.mobile.data.TransportId
import com.siow.mobile.data.TransportRuntime
import com.siow.mobile.data.VoiceMember
import com.siow.mobile.data.VoiceSnapshot
import com.siow.mobile.data.evaluateIceGathering
import com.siow.mobile.data.isMediaVerified
import com.siow.mobile.data.parsePeerMediaEncryption
import com.siow.mobile.data.parsePeerMediaReport
import com.siow.mobile.data.shouldRestartForMediaStall
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.suspendCoroutine
import kotlin.coroutines.resume
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.DefaultVideoDecoderFactory
import org.webrtc.DefaultVideoEncoderFactory
import org.webrtc.EglBase
import org.webrtc.IceCandidate
import org.webrtc.IceCandidateErrorEvent
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.MediaStreamTrack
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsReport
import org.webrtc.RtpReceiver
import org.webrtc.RtpSender
import org.webrtc.RtpTransceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.SurfaceViewRenderer
import org.webrtc.VideoSink
import org.webrtc.VideoTrack
import org.webrtc.audio.JavaAudioDeviceModule
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean

data class VoiceProfile(
    val id: String,
    val maxBitrate: Int,
    val opusMaxAverageBitrate: Int,
    val stereo: Boolean,
    val dtx: Boolean,
    val fec: Boolean,
)

fun voiceProfileFor(id: String): VoiceProfile = when (id) {
    "low" -> VoiceProfile("low", 24_000, 24_000, false, true, true)
    "high" -> VoiceProfile("high", 96_000, 96_000, true, false, true)
    else -> VoiceProfile("balanced", 48_000, 48_000, false, false, true)
}

data class VoiceUiState(
    val joining: Boolean = false,
    val joined: Boolean = false,
    val desiredChannelId: String? = null,
    val roomChannelId: String? = null,
    val members: List<VoiceMember> = emptyList(),
    val sharerUserId: String? = null,
    /** Effective microphone mute (manual mute or deafen). */
    val muted: Boolean = false,
    val deafened: Boolean = false,
    val mutedPref: Boolean = false,
    val localError: String? = null,
    val peerStates: Map<String, String> = emptyMap(),
    val peerErrors: Map<String, String> = emptyMap(),
    val speaking: Set<String> = emptySet(),
    val hasLocalMedia: Boolean = false,
    /** Per-peer RTP/ICE media-path diagnostics (real transmission verification). */
    val peerMedia: Map<String, PeerMediaDiagnostics> = emptyMap(),
    /** Per-peer DTLS-SRTP media encryption verification from transport stats. */
    val peerEncryption: Map<String, PeerMediaEncryption> = emptyMap(),
)

/**
 * Native WebRTC voice engine mirroring the desktop client's signaling contract:
 *  - deterministic offerer (`myId < peerId` string compare)
 *  - initiator adds 3 transceivers: mic audio (sendrecv), spare audio (sendrecv),
 *    video/placeholder (sendrecv); the non-initiator binds senders from the
 *    remote offer and answers.
 *  - signaling payload kinds: offer | answer | candidate | restart | renegotiate.
 *  - signaling to `siow-music-bot` is routed by the server to the music session
 *    (the bot answers the first audio m-line as sendonly and inactivates others).
 * All PeerConnection work runs on the main thread (WebRTC requires a Looper).
 */
class VoiceEngine(
    private val context: Context,
    private val scope: CoroutineScope,
    private val host: Host,
) {
    interface Host {
        fun voiceSendWs(obj: JSONObject): Boolean
        fun voiceMyId(): String?
        fun voiceOnline(): Boolean
        fun voiceProfile(): VoiceProfile
        fun voicePrefs(muted: Boolean, deafened: Boolean)
        /** Cached server-provided ICE/TURN servers, empty to use STUN fallback. */
        fun voiceIceServers(): List<IceServerConfig> = emptyList()
        /** Request an asynchronous credential refresh (best effort). */
        fun voiceRefreshIceServers() {}
    }

    companion object {
        private const val TAG = "SiowVoice"
        const val MUSIC_BOT_ID = "siow-music-bot"
        private const val SPEAKING_THRESHOLD = 0.018
        private const val JOIN_TIMEOUT_MS = 6000L
        private const val ICE_GATHER_TIMEOUT_MS = 7000L
        private const val MEDIA_STALL_MS = 6000L
        @Volatile private var factoryInitialized = false
    }

    private val _ui = MutableStateFlow(VoiceUiState())
    val ui: StateFlow<VoiceUiState> = _ui.asStateFlow()

    private var factory: PeerConnectionFactory? = null
    private var eglBase: EglBase? = null
    private var adm: JavaAudioDeviceModule? = null
    private var audioSource: AudioSource? = null
    private var localTrack: AudioTrack? = null

    private var desiredChannelId: String? = null
    private var confirmedChannelId: String? = null
    private var awaitingJoin = false
    private var leaving = false
    private var joinSeq = 0
    private var joinTimeoutJob: Job? = null
    private var talkingJob: Job? = null

    private var mutedPref = false
    private var deafened = false

    private val peers = HashMap<String, Peer>()
    private val pendingSignals = HashMap<String, MutableList<JSONObject>>()
    private val videoSinks = HashMap<String, VideoSink>()

    private val latestRemoteLevels = HashMap<String, Double>()
    private var latestLocalLevel = 0.0
    private var lastSpeaking: Set<String> = emptySet()

    private class Peer(
        val id: String,
        val initiator: Boolean,
        val pc: PeerConnection,
    ) {
        var closed = false
        var micSender: RtpSender? = null
        var screenAudioSender: RtpSender? = null
        var videoSender: RtpSender? = null
        var sendersReady = false
        var makingOffer = false
        var signalingState: PeerConnection.SignalingState = PeerConnection.SignalingState.STABLE
        var connectionState: PeerConnection.PeerConnectionState = PeerConnection.PeerConnectionState.NEW
        var iceConnectionState: PeerConnection.IceConnectionState = PeerConnection.IceConnectionState.NEW
        var remoteMicTrack: AudioTrack? = null
        var remoteScreenAudioTrack: AudioTrack? = null
        var remoteVideoTrack: VideoTrack? = null
        val remoteAudioTracks = ArrayList<AudioTrack>()
        val iceBuffer = IceCandidateBuffer()
        var iceRestarts = 0
        var restartJob: Job? = null
        var lastRestartAttemptAt = 0L
        var iceGathering: String = "pending"
        var iceGatherStartedAt: Long = System.currentTimeMillis()
        var iceGatherMs: Long? = null
        var iceGatherEvaluated = false
        val gatheredCandidates = ArrayList<String>()
        var iceGatherError: String? = null
        var iceGatherErrorCode: Int? = null
        var iceGatherTimeoutJob: Job? = null
        var iceGatherVersion = 0
        var encryptionProbeJob: Job? = null
        var encryptionAttempts = 0
        var encryptionProbeStarted = false
        var encryptionLast: PeerMediaEncryption? = null
        var mediaLast: PeerMediaDiagnostics? = null
        val queue = ArrayDeque<suspend () -> Unit>()
        var processing = false
        // Verified RTP / ICE media health (never inferred from signaling).
        var mediaPrev: MediaPrev? = null
        var mediaLastObsAt = 0L
        var mediaStallRestarts = 0
        var mediaFailureReported: String? = null
        var mediaLastTransport: TransportId? = null
    }

    private data class MediaPrev(
        val at: Long,
        val totalBytes: Long,
        val totalPackets: Long,
        val audioBytes: Long,
        val audioPackets: Long,
        val audioReceived: Long,
        val videoBytes: Long,
        val videoPackets: Long,
        val videoReceived: Long,
        val audioLost: Long,
        val videoLost: Long,
    )

    // ------------------------------------------------------------------ public API

    fun eglContext(): EglBase.Context? = eglBase?.eglBaseContext

    fun join(channelId: String) {
        if (!host.voiceOnline()) {
            setLocalError("@err_not_connected")
            return
        }
        if (desiredChannelId == channelId && (confirmedChannelId == channelId || awaitingJoin)) return
        if (awaitingJoin && desiredChannelId == channelId) return
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            setLocalError("@err_mic_permission")
            return
        }
        val seq = ++joinSeq
        if (confirmedChannelId != null) {
            // Switching rooms: tell the server we left so no stale participant stays behind.
            leaveInternal(notifyServer = true, preservePrefs = true)
        }
        desiredChannelId = channelId
        awaitingJoin = true
        leaving = false
        publish(
            _ui.value.copy(
                joining = true,
                joined = false,
                localError = null,
                desiredChannelId = channelId,
                peerStates = emptyMap(),
                peerErrors = emptyMap(),
                peerMedia = emptyMap(),
                peerEncryption = emptyMap(),
                speaking = emptySet(),
            )
        )
        try {
            ensureFactory()
            ensureLocalMedia()
        } catch (e: Throwable) {
            Log.e(TAG, "media setup failed", e)
            failJoin("@err_voice_media")
            return
        }
        if (seq != joinSeq || !awaitingJoin) return
        startTalkingLoop()
        // Logically we are now seated in the target room while the server
        // confirms; this mirrors the desktop client's `joinedChannelId` and lets
        // room snapshots confirm the join or detect server-side removal.
        confirmedChannelId = channelId
        host.voiceRefreshIceServers()
        val sent = host.voiceSendWs(JSONObject().put("type", "voice.join").put("channel_id", channelId))
        if (!sent) {
            failJoin("@err_not_connected")
            return
        }
        joinTimeoutJob?.cancel()
        joinTimeoutJob = scope.launch {
            delay(JOIN_TIMEOUT_MS)
            if (awaitingJoin && seq == joinSeq) failJoin("@err_voice_join_timeout")
        }
        publish(_ui.value.copy(hasLocalMedia = localTrack != null))
    }

    fun leave() {
        leaving = true
        joinSeq++
        val wasInRoom = confirmedChannelId != null || awaitingJoin
        desiredChannelId = null
        joinTimeoutJob?.cancel(); joinTimeoutJob = null
        val channelToLeave = confirmedChannelId
        closeAllPeers()
        teardownLocalMedia()
        awaitingJoin = false
        confirmedChannelId = null
        if (wasInRoom) {
            host.voiceSendWs(JSONObject().put("type", "voice.leave"))
        }
        mutedPref = false
        deafened = false
        host.voicePrefs(mutedPref, deafened)
        leaving = false
        pendingSignals.clear()
        publish(
            VoiceUiState(
                joined = false,
                joining = false,
                desiredChannelId = null,
                muted = false,
                deafened = false,
                mutedPref = false,
                localError = null,
                hasLocalMedia = false,
            )
        )
        // channelToLeave referenced for clarity; nothing else to release.
        if (channelToLeave == null && !wasInRoom) Unit
    }

    fun toggleMute() {
        if (desiredChannelId == null) return
        mutedPref = !mutedPref
        host.voicePrefs(mutedPref, deafened)
        applyMicEnabled()
        sendVoiceState()
        publish(_ui.value.copy(muted = mutedPref || deafened, mutedPref = mutedPref))
    }

    fun toggleDeafen() {
        if (desiredChannelId == null) return
        deafened = !deafened
        host.voicePrefs(mutedPref, deafened)
        applyRemoteAudioEnabled()
        applyMicEnabled()
        sendVoiceState()
        publish(_ui.value.copy(deafened = deafened, muted = mutedPref || deafened, mutedPref = mutedPref))
        refreshSpeaking()
    }

    // ------------------------------------------------------------------ WS callbacks (main thread)

    fun onRoomSnapshot(snapshot: VoiceSnapshot) {
        // Defensive de-duplication by user id: a participant must never appear twice.
        val seen = HashSet<String>()
        val members = snapshot.members.filter { seen.add(it.user.id) }
        val room = snapshot.copy(members = members)
        val myId = host.voiceMyId()
        val inRoom = myId != null && members.any { it.user.id == myId }
        val joinedId = confirmedChannelId

        if (joinedId != null && inRoom) {
            // Confirmed seat in the room (or a room broadcast while seated).
            if (awaitingJoin) {
                awaitingJoin = false
                joinTimeoutJob?.cancel(); joinTimeoutJob = null
            }
            confirmedChannelId = room.channelId ?: joinedId
            // Server seats new participants with mute/deafen reset; re-assert prefs.
            val self = members.firstOrNull { it.user.id == myId }
            val wantMuted = mutedPref || deafened
            if (self != null && (self.muted != wantMuted || self.deafened != deafened)) {
                sendVoiceState()
            }
            val ids = members.map { it.user.id }.toSet()
            val it = peers.keys.iterator()
            while (it.hasNext()) {
                val id = it.next()
                if (id == myId || id !in ids) {
                    peers[id]?.let { closePeer(it) }
                    it.remove()
                    latestRemoteLevels.remove(id)
                }
            }
            for (m in members) {
                if (m.user.id == myId) continue
                ensurePeer(m.user.id)
            }
        } else if (joinedId != null && !inRoom && !awaitingJoin && !leaving) {
            // Removed from the room by the server (restart, permission change, ...).
            joinSeq++
            closeAllPeers()
            teardownLocalMedia()
            confirmedChannelId = null
            desiredChannelId = null
            pendingSignals.clear()
            latestRemoteLevels.clear()
            latestLocalLevel = 0.0
            host.voicePrefs(mutedPref, false)
            publish(
                VoiceUiState(
                    joined = false,
                    joining = false,
                    roomChannelId = room.channelId,
                    members = members,
                    sharerUserId = room.sharerUserId,
                    mutedPref = mutedPref,
                    deafened = false,
                    muted = mutedPref,
                )
            )
            return
        } else if (joinedId == null && !awaitingJoin) {
            // Not seated and not joining: only viewing the room roster.
            closeAllPeers()
        }

        // Recompute peer states / media diagnostics and publish.
        val peerStates = HashMap<String, String>()
        val peerMedia = HashMap<String, PeerMediaDiagnostics>()
        val peerEncryption = HashMap<String, PeerMediaEncryption>()
        for ((id, p) in peers) {
            peerStates[id] = linkState(p.connectionState)
            p.mediaLast?.let { peerMedia[id] = it }
            p.encryptionLast?.let { peerEncryption[id] = it }
        }
        publish(
            _ui.value.copy(
                joining = awaitingJoin,
                joined = confirmedChannelId != null && inRoom,
                desiredChannelId = desiredChannelId,
                roomChannelId = room.channelId,
                members = members,
                sharerUserId = room.sharerUserId,
                peerStates = peerStates,
                peerMedia = peerMedia,
                peerEncryption = peerEncryption,
                muted = mutedPref || deafened,
                deafened = deafened,
                mutedPref = mutedPref,
                hasLocalMedia = localTrack != null,
            )
        )
        refreshSpeaking()
    }

    fun onSignal(from: String, payload: JSONObject) {
        if (desiredChannelId == null) return
        val peer = peers[from]
        if (peer == null) {
            val list = pendingSignals.getOrPut(from) { ArrayList() }
            if (list.size < 100) list.add(payload)
            return
        }
        enqueue(peer) { processSignal(peer, payload) }
    }

    fun onServerError(message: String) {
        if (awaitingJoin) {
            failJoin(message.ifBlank { "@err_voice_generic" })
        }
    }

    fun onWsDown() {
        if (confirmedChannelId == null && !awaitingJoin) return
        joinSeq++
        joinTimeoutJob?.cancel(); joinTimeoutJob = null
        closeAllPeers()
        teardownLocalMedia()
        confirmedChannelId = null
        awaitingJoin = false
        pendingSignals.clear()
        latestRemoteLevels.clear()
        latestLocalLevel = 0.0
        lastSpeaking = emptySet()
        publish(
            _ui.value.copy(
                joined = false,
                joining = false,
                roomChannelId = null,
                members = emptyList(),
                sharerUserId = null,
                peerStates = emptyMap(),
                peerErrors = emptyMap(),
                peerMedia = emptyMap(),
                peerEncryption = emptyMap(),
                speaking = emptySet(),
                muted = mutedPref || deafened,
                hasLocalMedia = false,
            )
        )
    }

    fun onWsOnline() {
        val desired = desiredChannelId
        if (desired != null && confirmedChannelId == null && !awaitingJoin) {
            join(desired)
        }
    }

    /**
     * A network change gives ICE a fresh recovery budget, but live paths are
     * kept untouched until ICE itself reports failure/disconnect (mirrors the
     * desktop handleNetworkResume behavior).
     */
    fun onNetworkResume() {
        if (peers.isEmpty()) return
        var connected = false
        for (peer in peers.values.toList()) {
            if (peer.closed) continue
            val state = peer.connectionState
            if (state == PeerConnection.PeerConnectionState.FAILED ||
                state == PeerConnection.PeerConnectionState.DISCONNECTED
            ) {
                peer.iceRestarts = 0
                peer.mediaStallRestarts = 0
                peer.mediaFailureReported = null
                resetPeerEncryption(peer)
                peer.restartJob?.cancel(); peer.restartJob = null
                if (state == PeerConnection.PeerConnectionState.FAILED) {
                    attemptRestart(peer)
                } else {
                    peer.restartJob = scope.launch {
                        delay(500)
                        peer.restartJob = null
                        if (peer.closed) return@launch
                        val s = peer.connectionState
                        if (s == PeerConnection.PeerConnectionState.DISCONNECTED ||
                            s == PeerConnection.PeerConnectionState.FAILED
                        ) attemptRestart(peer)
                    }
                }
            } else if (state == PeerConnection.PeerConnectionState.CONNECTED) {
                connected = true
            }
        }
        // Refresh media/ICE stats immediately after resume for live paths.
        if (connected) pollStats()
    }

    fun reset() {
        joinSeq++
        desiredChannelId = null
        leaving = true
        joinTimeoutJob?.cancel(); joinTimeoutJob = null
        closeAllPeers()
        teardownLocalMedia()
        awaitingJoin = false
        confirmedChannelId = null
        pendingSignals.clear()
        mutedPref = false
        deafened = false
        leaving = false
        latestRemoteLevels.clear()
        latestLocalLevel = 0.0
        lastSpeaking = emptySet()
        publish(VoiceUiState())
    }

    /** Called by the system when RECORD_AUDIO is revoked mid-call. */
    fun onMicPermissionLost() {
        if (desiredChannelId != null) {
            scope.launch {
                delay(50)
                if (desiredChannelId != null) {
                    leave()
                    setLocalError("@err_mic_permission")
                }
            }
        }
    }

    // ------------------------------------------------------------------ video rendering

    fun attachRenderer(peerId: String, renderer: SurfaceViewRenderer) {
        attachRenderer(peerId, renderer as VideoSink)
    }

    fun attachRenderer(peerId: String, sink: VideoSink) {
        val old = videoSinks.put(peerId, sink)
        val track = peers[peerId]?.remoteVideoTrack
        if (old != null && old !== sink) {
            try { track?.removeSink(old) } catch (_: Throwable) {}
        }
        if (track != null && old !== sink) {
            try { track.addSink(sink) } catch (_: Throwable) {}
        }
    }

    fun detachRenderer(peerId: String, sink: VideoSink) {
        if (videoSinks[peerId] === sink) videoSinks.remove(peerId)
        try { peers[peerId]?.remoteVideoTrack?.removeSink(sink) } catch (_: Throwable) {}
    }

    // ------------------------------------------------------------------ WebRTC setup

    private fun ensureFactory() {
        if (factory != null) return
        if (!factoryInitialized) {
            PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                    .setEnableInternalTracer(false)
                    .createInitializationOptions()
            )
            factoryInitialized = true
        }
        val egl = EglBase.create()
        eglBase = egl
        val deviceModule = try {
            JavaAudioDeviceModule.builder(context.applicationContext)
                .setUseHardwareAcousticEchoCanceler(JavaAudioDeviceModule.isBuiltInAcousticEchoCancelerSupported())
                .setUseHardwareNoiseSuppressor(JavaAudioDeviceModule.isBuiltInNoiseSuppressorSupported())
                .setAudioAttributes(
                    android.media.AudioAttributes.Builder()
                        .setUsage(android.media.AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                )
                .createAudioDeviceModule()
        } catch (e: Throwable) {
            Log.w(TAG, "JavaAudioDeviceModule unavailable, using WebRTC default", e)
            null
        }
        adm = deviceModule
        val builder = PeerConnectionFactory.builder()
            .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl.eglBaseContext))
            .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl.eglBaseContext, true, true))
        if (deviceModule != null) builder.setAudioDeviceModule(deviceModule)
        factory = builder.createPeerConnectionFactory()
    }

    private fun ensureLocalMedia() {
        val f = factory ?: error("factory not ready")
        if (localTrack == null) {
            val source = f.createAudioSource(MediaConstraints())
            val track = f.createAudioTrack("siow-mic", source)
            audioSource = source
            localTrack = track
        }
        applyMicEnabled()
        routeAudioForCall()
    }

    private var audioManager: android.media.AudioManager? = null

    /** Best-effort call audio routing: Bluetooth/wired headset when present, otherwise speakerphone. */
    private fun routeAudioForCall() {
        try {
            val am = context.getSystemService(android.media.AudioManager::class.java) ?: return
            audioManager = am
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
                val devices = am.availableCommunicationDevices
                val pick = devices.firstOrNull { it.type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO }
                    ?: devices.firstOrNull {
                        it.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                            it.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                            it.type == android.media.AudioDeviceInfo.TYPE_USB_HEADSET
                    }
                    ?: devices.firstOrNull { it.type == android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
                if (pick != null) am.setCommunicationDevice(pick)
            } else {
                @Suppress("DEPRECATION")
                am.isSpeakerphoneOn = true
            }
        } catch (_: Throwable) {
        }
    }

    private fun restoreAudioRoute() {
        try {
            val am = audioManager ?: return
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
                am.clearCommunicationDevice()
            } else {
                @Suppress("DEPRECATION")
                am.isSpeakerphoneOn = false
            }
        } catch (_: Throwable) {
        }
    }

    private fun teardownLocalMedia() {
        stopTalkingLoop()
        restoreAudioRoute()
        try { localTrack?.setEnabled(false) } catch (_: Throwable) {}
        try { localTrack?.dispose() } catch (_: Throwable) {}
        try { audioSource?.dispose() } catch (_: Throwable) {}
        localTrack = null
        audioSource = null
    }

    private fun failJoin(code: String) {
        joinSeq++
        awaitingJoin = false
        desiredChannelId = null
        confirmedChannelId = null
        joinTimeoutJob?.cancel(); joinTimeoutJob = null
        closeAllPeers()
        teardownLocalMedia()
        pendingSignals.clear()
        publish(
            VoiceUiState(
                joining = false,
                joined = false,
                desiredChannelId = null,
                localError = code,
                mutedPref = mutedPref,
                muted = mutedPref,
                deafened = deafened,
                hasLocalMedia = false,
            )
        )
    }

    private fun setLocalError(code: String) {
        publish(_ui.value.copy(localError = code))
    }

    private fun leaveInternal(notifyServer: Boolean, preservePrefs: Boolean) {
        if (notifyServer && (confirmedChannelId != null || awaitingJoin)) {
            host.voiceSendWs(JSONObject().put("type", "voice.leave"))
        }
        joinTimeoutJob?.cancel(); joinTimeoutJob = null
        closeAllPeers()
        teardownLocalMedia()
        awaitingJoin = false
        confirmedChannelId = null
        pendingSignals.clear()
        latestRemoteLevels.clear()
        if (!preservePrefs) {
            mutedPref = false
            deafened = false
            host.voicePrefs(mutedPref, deafened)
        }
    }

    private fun rtcConfig(): PeerConnection.RTCConfiguration {
        val fetched = host.voiceIceServers().mapNotNull { s ->
            try {
                if (s.urls.isEmpty()) return@mapNotNull null
                val b = PeerConnection.IceServer.builder(s.urls)
                if (!s.username.isNullOrEmpty()) b.setUsername(s.username)
                if (!s.credential.isNullOrEmpty()) b.setPassword(s.credential)
                b.createIceServer()
            } catch (e: Throwable) {
                Log.w(TAG, "ignoring invalid ICE server entry", e)
                null
            }
        }
        val servers = if (fetched.isNotEmpty()) fetched else listOf(
            PeerConnection.IceServer.builder("stun:stun.l.google.com:19302").createIceServer(),
            PeerConnection.IceServer.builder("stun:stun1.l.google.com:19302").createIceServer(),
        )
        return PeerConnection.RTCConfiguration(servers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            iceCandidatePoolSize = 2
        }
    }

    private fun ensurePeer(peerId: String): Peer? {
        peers[peerId]?.let { if (!it.closed) return it }
        val myId = host.voiceMyId() ?: return null
        val mic = localTrack ?: return null
        val f = factory ?: return null
        val initiator = myId < peerId
        val pc: PeerConnection = try {
            f.createPeerConnection(rtcConfig(), object : PeerConnection.Observer {
                override fun onSignalingChange(newState: PeerConnection.SignalingState) {
                    peers[peerId]?.let { p -> if (!p.closed) p.signalingState = newState }
                }

                override fun onIceConnectionChange(newState: PeerConnection.IceConnectionState) {
                    peers[peerId]?.let { p ->
                        if (p.closed) return@let
                        p.iceConnectionState = newState
                        when (newState) {
                            PeerConnection.IceConnectionState.FAILED -> {
                                recordMediaFailure(p, "ice_failed")
                                refreshPeerMediaIce(p)
                                attemptRestart(p)
                            }
                            PeerConnection.IceConnectionState.DISCONNECTED,
                            PeerConnection.IceConnectionState.CONNECTED,
                            PeerConnection.IceConnectionState.COMPLETED -> refreshPeerMediaIce(p)
                            else -> {}
                        }
                    }
                }

                override fun onIceConnectionReceivingChange(receiving: Boolean) {}

                override fun onIceGatheringChange(newState: PeerConnection.IceGatheringState) {
                    val p = peers[peerId] ?: return
                    if (p.closed) return
                    when (newState) {
                        PeerConnection.IceGatheringState.COMPLETE ->
                            evaluatePeerIceGathering(p, endOfCandidates = true)
                        PeerConnection.IceGatheringState.GATHERING -> {
                            if (p.iceGathering == "pending") refreshPeerMediaIce(p)
                        }
                        else -> {}
                    }
                }

                override fun onIceCandidate(candidate: IceCandidate) {
                    val p = peers[peerId] ?: return
                    if (p.closed) return
                    val raw = candidate.sdp
                    if (raw.isNotEmpty() && !p.gatheredCandidates.contains(raw)) {
                        p.gatheredCandidates.add(raw)
                        if (p.gatheredCandidates.size > 100) p.gatheredCandidates.removeAt(0)
                    }
                    evaluatePeerIceGathering(p)
                    sendSignal(
                        peerId,
                        JSONObject().put("kind", "candidate").put(
                            "candidate",
                            JSONObject()
                                .put("candidate", candidate.sdp)
                                .put("sdpMid", candidate.sdpMid)
                                .put("sdpMLineIndex", candidate.sdpMLineIndex)
                        )
                    )
                }

                override fun onIceCandidateError(event: IceCandidateErrorEvent) {
                    val p = peers[peerId] ?: return
                    if (p.closed) return
                    val code = event.errorCode
                    val text = event.errorText.orEmpty()
                    if (code >= 700) {
                        Log.w(TAG, "ICE server error $code for $peerId: $text")
                    }
                    // Store only the numeric code in diagnostics so no ICE URL/host
                    // ever leaks into UI state; raw error text stays in logcat.
                    p.iceGatherError = if (code != 0) code.toString() else "ice_error"
                    p.iceGatherErrorCode = if (code != 0) code else null
                    if (code == 701 || code >= 700) {
                        evaluatePeerIceGathering(p, failed = true, errorCode = p.iceGatherErrorCode)
                    } else {
                        refreshPeerMediaIce(p)
                    }
                }

                override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}

                override fun onAddStream(stream: MediaStream) {}

                override fun onRemoveStream(stream: MediaStream) {}

                override fun onDataChannel(channel: DataChannel) {}

                override fun onRenegotiationNeeded() {
                    val p = peers[peerId] ?: return
                    if (p.closed || !p.initiator || p.makingOffer) return
                    if (p.signalingState != PeerConnection.SignalingState.STABLE) return
                    doOffer(p)
                }

                override fun onAddTrack(receiver: RtpReceiver, mediaStreams: Array<out MediaStream>?) {}

                override fun onTrack(transceiver: RtpTransceiver) {
                    val p = peers[peerId] ?: return
                    if (!p.closed) handleRemoteTrack(p, transceiver)
                }

                override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
                    val p = peers[peerId] ?: return
                    if (!p.closed) handleConnectionState(p, newState)
                }
            }) ?: throw IllegalStateException("createPeerConnection returned null")
        } catch (e: Throwable) {
            Log.e(TAG, "failed to create peer connection for $peerId", e)
            return null
        }
        val peer = Peer(peerId, initiator, pc)
        peers[peerId] = peer
        beginPeerIceGathering(peer)

        if (initiator) {
            val init = RtpTransceiver.RtpTransceiverInit(RtpTransceiver.RtpTransceiverDirection.SEND_RECV)
            val t0 = pc.addTransceiver(mic, init)
            val t1 = pc.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_AUDIO, init)
            val t2 = pc.addTransceiver(MediaStreamTrack.MediaType.MEDIA_TYPE_VIDEO, init)
            peer.micSender = t0?.sender
            peer.screenAudioSender = t1?.sender
            peer.videoSender = t2?.sender
            peer.sendersReady = true
            applyAudioBitrate(peer)
            doOffer(peer)
        }

        // Flush signals that arrived before the peer existed.
        val pending = pendingSignals.remove(peerId)
        if (pending != null) {
            for (sig in pending) enqueue(peer) { processSignal(peer, sig) }
        }
        return peer
    }

    private fun closePeer(peer: Peer) {
        if (peer.closed) return
        peer.closed = true
        peer.restartJob?.cancel(); peer.restartJob = null
        peer.iceGatherTimeoutJob?.cancel(); peer.iceGatherTimeoutJob = null
        peer.encryptionProbeJob?.cancel(); peer.encryptionProbeJob = null
        peer.queue.clear()
        peer.processing = false
        peer.iceBuffer.reset()
        peer.gatheredCandidates.clear()
        val sink = videoSinks.remove(peer.id)
        if (sink != null) {
            try { peer.remoteVideoTrack?.removeSink(sink) } catch (_: Throwable) {}
        }
        try { peer.remoteVideoTrack?.setEnabled(false) } catch (_: Throwable) {}
        try { peer.pc.close() } catch (_: Throwable) {}
        try { peer.pc.dispose() } catch (_: Throwable) {}
        peer.remoteAudioTracks.clear()
        peer.remoteMicTrack = null
        peer.remoteScreenAudioTrack = null
        peer.remoteVideoTrack = null
        val ui = _ui.value
        if (ui.peerStates.containsKey(peer.id) || ui.peerErrors.containsKey(peer.id) ||
            ui.peerMedia.containsKey(peer.id) || ui.peerEncryption.containsKey(peer.id) ||
            ui.speaking.contains(peer.id)
        ) {
            publish(
                ui.copy(
                    peerStates = ui.peerStates - peer.id,
                    peerErrors = ui.peerErrors - peer.id,
                    peerMedia = ui.peerMedia - peer.id,
                    peerEncryption = ui.peerEncryption - peer.id,
                    speaking = ui.speaking - peer.id,
                )
            )
        }
    }

    private fun closeAllPeers() {
        for (p in peers.values.toList()) closePeer(p)
        peers.clear()
    }

    // ------------------------------------------------------------------ signaling queue & SDP

    private fun enqueue(peer: Peer, task: suspend () -> Unit) {
        if (peer.closed) return
        peer.queue.addLast(task)
        if (!peer.processing) processQueue(peer)
    }

    private fun processQueue(peer: Peer) {
        if (peer.closed) {
            peer.queue.clear()
            peer.processing = false
            return
        }
        val next = peer.queue.removeFirstOrNull()
        if (next == null) {
            peer.processing = false
            return
        }
        peer.processing = true
        scope.launch {
            try {
                next()
            } catch (e: Throwable) {
                Log.w(TAG, "signaling task failed for ${peer.id}: ${e.message}")
            }
            if (peer.closed) {
                peer.queue.clear()
                peer.processing = false
            } else {
                processQueue(peer)
            }
        }
    }

    private fun sendSignal(target: String, payload: JSONObject) {
        host.voiceSendWs(
            JSONObject()
                .put("type", "voice.signal")
                .put("target", target)
                .put("payload", payload)
        )
    }

    private fun doOffer(peer: Peer) {
        if (!peer.initiator || peer.closed) return
        enqueue(peer) {
            if (peer.closed || peer.makingOffer) return@enqueue
            if (peer.signalingState != PeerConnection.SignalingState.STABLE &&
                peer.signalingState != PeerConnection.SignalingState.HAVE_LOCAL_OFFER
            ) return@enqueue
            if (peer.signalingState == PeerConnection.SignalingState.HAVE_LOCAL_OFFER) return@enqueue
            peer.makingOffer = true
            try {
                val offer = createOffer(peer.pc)
                setLocalDescription(peer.pc, offer)
                val local = peer.pc.localDescription ?: offer
                sendSignal(
                    peer.id,
                    JSONObject().put("kind", "offer").put(
                        "sdp",
                        JSONObject().put("type", "offer").put("sdp", local.description)
                    )
                )
            } finally {
                peer.makingOffer = false
            }
        }
    }

    private suspend fun processSignal(peer: Peer, payload: JSONObject) {
        if (peer.closed) return
        val pc = peer.pc
        when (payload.optString("kind")) {
            "offer" -> {
                val sdpObj = payload.optJSONObject("sdp") ?: return
                val remote = SessionDescription(SessionDescription.Type.OFFER, sdpObj.optString("sdp"))
                setRemoteDescription(pc, remote)
                if (!peer.sendersReady) bindSendersFromRemoteOffer(peer)
                flushCandidates(peer)
                val answer = createAnswer(pc)
                setLocalDescription(pc, answer)
                val local = pc.localDescription ?: answer
                sendSignal(
                    peer.id,
                    JSONObject().put("kind", "answer").put(
                        "sdp",
                        JSONObject().put("type", "answer").put("sdp", local.description)
                    )
                )
            }

            "answer" -> {
                val sdpObj = payload.optJSONObject("sdp") ?: return
                setRemoteDescription(pc, SessionDescription(SessionDescription.Type.ANSWER, sdpObj.optString("sdp")))
                flushCandidates(peer)
            }

            "candidate" -> {
                val c = payload.optJSONObject("candidate") ?: return
                val sdpMid: String? = if (!c.isNull("sdpMid")) c.optString("sdpMid") else null
                val mLine: Int? = if (!c.isNull("sdpMLineIndex")) c.optInt("sdpMLineIndex", 0) else null
                val init = IceCandidateInit(c.optString("candidate"), sdpMid, mLine)
                if (init.candidate.isEmpty()) return
                // Bounded, deduplicated per-peer buffer. It queues until the remote
                // description is applied and drops duplicates/overflows.
                if (peer.iceBuffer.add(init) != "queued") return
                if (!peer.iceBuffer.hasRemoteDescription) return
                try {
                    pc.addIceCandidate(IceCandidate(sdpMid, mLine ?: 0, init.candidate))
                } catch (e: Throwable) {
                    Log.w(TAG, "addIceCandidate failed for ${peer.id}: ${e.message}")
                }
            }

            "restart" -> {
                if (peer.initiator && !peer.closed) {
                    if (peer.iceRestarts >= 2) {
                        publish(_ui.value.copy(peerErrors = _ui.value.peerErrors + (peer.id to "ice_failed")))
                        return
                    }
                    peer.iceRestarts += 1
                    peer.lastRestartAttemptAt = System.currentTimeMillis()
                    peer.encryptionProbeStarted = false
                    peer.encryptionProbeJob?.cancel(); peer.encryptionProbeJob = null
                    beginPeerIceGathering(peer)
                    try { pc.restartIce() } catch (_: Throwable) {}
                    peer.signalingState = PeerConnection.SignalingState.STABLE
                    doOffer(peer)
                }
            }

            "renegotiate" -> {
                // Media-quality profile changes are not negotiated from this client.
            }
        }
    }

    private suspend fun bindSendersFromRemoteOffer(peer: Peer) {
        val trans = peer.pc.transceivers
        if (trans.isEmpty()) return
        peer.micSender = trans.getOrNull(0)?.sender
        peer.screenAudioSender = trans.getOrNull(1)?.sender
        peer.videoSender = trans.getOrNull(2)?.sender
        val mic = localTrack
        try {
            for (i in 0 until minOf(3, trans.size)) {
                if (trans[i].direction == RtpTransceiver.RtpTransceiverDirection.RECV_ONLY) {
                    trans[i].direction = RtpTransceiver.RtpTransceiverDirection.SEND_RECV
                }
            }
            if (mic != null) trans[0].sender?.setTrack(mic, false)
            trans.getOrNull(1)?.sender?.setTrack(null, false)
            trans.getOrNull(2)?.sender?.setTrack(null, false)
        } catch (e: Throwable) {
            Log.w(TAG, "could not bind senders for ${peer.id}: ${e.message}")
        }
        peer.sendersReady = true
        applyAudioBitrate(peer)
    }

    private suspend fun flushCandidates(peer: Peer) {
        val list = peer.iceBuffer.markRemoteDescriptionReady()
        for (c in list) {
            try {
                peer.pc.addIceCandidate(IceCandidate(c.sdpMid, c.sdpMLineIndex ?: 0, c.candidate))
            } catch (e: Throwable) {
                Log.w(TAG, "queued addIceCandidate failed for ${peer.id}: ${e.message}")
            }
        }
    }

    private fun handleRemoteTrack(peer: Peer, transceiver: RtpTransceiver) {
        val trans = peer.pc.transceivers
        var index = trans.indexOfFirst { it.mid != null && it.mid == transceiver.mid }
        if (index < 0) index = trans.indexOfFirst { it.receiver === transceiver.receiver }
        val track = transceiver.receiver?.track() ?: return
        if (track is AudioTrack) {
            if (index < 0) index = if (peer.remoteMicTrack == null) 0 else 1
            if (index == 0) {
                peer.remoteMicTrack = track
            } else {
                if (index == 1) peer.remoteScreenAudioTrack = track
            }
            if (!peer.remoteAudioTracks.contains(track)) peer.remoteAudioTracks.add(track)
            try { track.setEnabled(!deafened) } catch (_: Throwable) {}
        } else if (track is VideoTrack) {
            peer.remoteVideoTrack = track
            val sink = videoSinks[peer.id]
            if (sink != null) {
                try { track.addSink(sink) } catch (_: Throwable) {}
            }
        }
    }

    private fun handleConnectionState(peer: Peer, state: PeerConnection.PeerConnectionState) {
        peer.connectionState = state
        val link = linkState(state)
        val cur = _ui.value
        if (cur.peerStates[peer.id] != link) {
            publish(cur.copy(peerStates = cur.peerStates + (peer.id to link)))
        }
        when (state) {
            PeerConnection.PeerConnectionState.CONNECTED -> {
                peer.restartJob?.cancel(); peer.restartJob = null
                peer.iceRestarts = 0
                peer.mediaStallRestarts = 0
                peer.mediaFailureReported = null
                if (!peer.encryptionProbeStarted) {
                    // Confirm DTLS-SRTP on the live transport once connected.
                    peer.encryptionProbeStarted = true
                    peer.encryptionAttempts = 0
                    startEncryptionProbe(peer)
                }
                refreshPeerMediaIce(peer)
                if (_ui.value.peerErrors.containsKey(peer.id)) {
                    publish(_ui.value.copy(peerErrors = _ui.value.peerErrors - peer.id))
                }
                applyAudioBitrate(peer)
            }

            PeerConnection.PeerConnectionState.FAILED -> {
                resetPeerEncryption(peer)
                recordMediaFailure(peer, "ice_failed")
                refreshPeerMediaIce(peer)
                attemptRestart(peer)
            }

            PeerConnection.PeerConnectionState.DISCONNECTED -> {
                resetPeerEncryption(peer)
                refreshPeerMediaIce(peer)
                if (peer.restartJob == null) {
                    peer.restartJob = scope.launch {
                        delay(3500)
                        peer.restartJob = null
                        if (!peer.closed && (peer.connectionState == PeerConnection.PeerConnectionState.DISCONNECTED ||
                                peer.connectionState == PeerConnection.PeerConnectionState.FAILED)
                        ) attemptRestart(peer)
                    }
                }
            }

            else -> {}
        }
        refreshSpeaking()
    }

    private fun attemptRestart(peer: Peer) {
        if (peer.closed) return
        if (peer.iceRestarts >= 2) {
            publish(_ui.value.copy(peerErrors = _ui.value.peerErrors + (peer.id to "ice_failed")))
            return
        }
        val now = System.currentTimeMillis()
        if (peer.iceRestarts > 0 && now - peer.lastRestartAttemptAt < 750L) return
        peer.iceRestarts += 1
        peer.lastRestartAttemptAt = now
        resetPeerEncryption(peer)
        beginPeerIceGathering(peer)
        if (peer.initiator) {
            try { peer.pc.restartIce() } catch (_: Throwable) {}
            // Allow a fresh offer even if a previous local description lingered.
            peer.signalingState = PeerConnection.SignalingState.STABLE
            peer.makingOffer = false
            doOffer(peer)
        } else {
            sendSignal(peer.id, JSONObject().put("kind", "restart"))
        }
    }

    private fun linkState(state: PeerConnection.PeerConnectionState): String = when (state) {
        PeerConnection.PeerConnectionState.NEW -> "new"
        PeerConnection.PeerConnectionState.CONNECTING -> "connecting"
        PeerConnection.PeerConnectionState.CONNECTED -> "connected"
        PeerConnection.PeerConnectionState.DISCONNECTED -> "disconnected"
        PeerConnection.PeerConnectionState.FAILED -> "failed"
        PeerConnection.PeerConnectionState.CLOSED -> "closed"
    }

    // ------------------------------------------------------------------ SDP coroutine bridges

    private fun once(): Pair<AtomicBoolean, (() -> Boolean)> {
        val flag = AtomicBoolean(false)
        return flag to { flag.compareAndSet(false, true) }
    }

    private suspend fun createOffer(pc: PeerConnection): SessionDescription = suspendCoroutine { cont ->
        pc.createOffer(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) { cont.resume(sdp) }
            override fun onCreateFailure(error: String) { cont.resumeWith(Result.failure(IllegalStateException("createOffer: $error"))) }
            override fun onSetSuccess() {}
            override fun onSetFailure(error: String) {}
        }, MediaConstraints())
    }

    private suspend fun createAnswer(pc: PeerConnection): SessionDescription = suspendCoroutine { cont ->
        pc.createAnswer(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) { cont.resume(sdp) }
            override fun onCreateFailure(error: String) { cont.resumeWith(Result.failure(IllegalStateException("createAnswer: $error"))) }
            override fun onSetSuccess() {}
            override fun onSetFailure(error: String) {}
        }, MediaConstraints())
    }

    private suspend fun setLocalDescription(pc: PeerConnection, sdp: SessionDescription) = suspendCoroutine { cont ->
        val (_, claim) = once()
        pc.setLocalDescription(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) {}
            override fun onCreateFailure(error: String) {}
            override fun onSetSuccess() { if (claim()) cont.resume(Unit) }
            override fun onSetFailure(error: String) {
                if (claim()) cont.resumeWith(Result.failure(IllegalStateException("setLocalDescription: $error")))
            }
        }, sdp)
    }

    private suspend fun setRemoteDescription(pc: PeerConnection, sdp: SessionDescription) = suspendCoroutine { cont ->
        val (_, claim) = once()
        pc.setRemoteDescription(object : SdpObserver {
            override fun onCreateSuccess(sdp: SessionDescription) {}
            override fun onCreateFailure(error: String) {}
            override fun onSetSuccess() { if (claim()) cont.resume(Unit) }
            override fun onSetFailure(error: String) {
                if (claim()) cont.resumeWith(Result.failure(IllegalStateException("setRemoteDescription: $error")))
            }
        }, sdp)
    }

    // ------------------------------------------------------------------ audio controls & stats

    private fun applyMicEnabled() {
        val enabled = !(mutedPref || deafened)
        try { localTrack?.setEnabled(enabled) } catch (_: Throwable) {}
    }

    private fun applyRemoteAudioEnabled() {
        for (peer in peers.values) {
            for (t in peer.remoteAudioTracks) {
                try { t.setEnabled(!deafened) } catch (_: Throwable) {}
            }
        }
    }

    private fun sendVoiceState() {
        host.voiceSendWs(
            JSONObject()
                .put("type", "voice.state")
                .put("muted", mutedPref || deafened)
                .put("deafened", deafened)
        )
    }

    private fun applyAudioBitrate(peer: Peer) {
        val profile = host.voiceProfile()
        val senders = listOfNotNull(peer.micSender, peer.screenAudioSender)
        for (sender in senders) {
            try {
                val params = sender.parameters ?: continue
                val enc = params.encodings.firstOrNull() ?: continue
                enc.maxBitrateBps = profile.maxBitrate
                enc.bitratePriority = if (profile.id == "high") 1.0 else 0.5
                try { params.degradationPreference = org.webrtc.RtpParameters.DegradationPreference.BALANCED } catch (_: Throwable) {}
                sender.setParameters(params)
            } catch (e: Throwable) {
                Log.w(TAG, "could not apply audio bitrate: ${e.message}")
            }
        }
    }

    private fun startTalkingLoop() {
        talkingJob?.cancel()
        talkingJob = scope.launch {
            while (isActive) {
                delay(650)
                pollStats()
            }
        }
    }

    private fun stopTalkingLoop() {
        talkingJob?.cancel(); talkingJob = null
    }

    private fun rtcEntries(report: RTCStatsReport?): List<StatsEntry>? {
        if (report == null) return null
        return try {
            report.statsMap.map { (id, stat) -> StatsEntry(id, stat.type, stat.members) }
        } catch (_: Throwable) {
            null
        }
    }

    private fun parseMediaStats(report: RTCStatsReport?): ParsedPeerMediaReport =
        parsePeerMediaReport(rtcEntries(report))

    private fun iceStateName(state: PeerConnection.IceConnectionState): String = when (state) {
        PeerConnection.IceConnectionState.NEW -> "new"
        PeerConnection.IceConnectionState.CHECKING -> "checking"
        PeerConnection.IceConnectionState.CONNECTED -> "connected"
        PeerConnection.IceConnectionState.COMPLETED -> "completed"
        PeerConnection.IceConnectionState.FAILED -> "failed"
        PeerConnection.IceConnectionState.DISCONNECTED -> "disconnected"
        PeerConnection.IceConnectionState.CLOSED -> "closed"
    }

    // ------------------------------------------------------------------ ICE gathering diagnostics

    private fun beginPeerIceGathering(peer: Peer) {
        if (peer.closed) return
        peer.iceGatherTimeoutJob?.cancel(); peer.iceGatherTimeoutJob = null
        peer.iceGatherVersion += 1
        val version = peer.iceGatherVersion
        peer.iceGatherStartedAt = System.currentTimeMillis()
        peer.iceGatherMs = null
        peer.iceGathering = "pending"
        peer.iceGatherEvaluated = false
        peer.gatheredCandidates.clear()
        peer.iceGatherError = null
        peer.iceGatherErrorCode = null
        peer.mediaFailureReported = null
        peer.iceGatherTimeoutJob = scope.launch {
            delay(ICE_GATHER_TIMEOUT_MS)
            if (peer.closed || peer.iceGatherVersion != version) return@launch
            peer.iceGatherTimeoutJob = null
            evaluatePeerIceGathering(peer, timedOut = true, version = version)
        }
        refreshPeerMediaIce(peer)
    }

    private fun evaluatePeerIceGathering(
        peer: Peer,
        failed: Boolean = false,
        errorCode: Int? = null,
        endOfCandidates: Boolean = false,
        timedOut: Boolean = false,
        version: Int = peer.iceGatherVersion,
    ) {
        if (peer.closed || version != peer.iceGatherVersion) return
        val startedAt = peer.iceGatherStartedAt
        val elapsed = maxOf(0L, System.currentTimeMillis() - startedAt)
        val resolved = endOfCandidates || timedOut
        // A TURN allocation error (701) must not hide working host/srflx paths.
        val relayOnlyError = failed && errorCode == 701 && peer.gatheredCandidates.isNotEmpty()
        val result = evaluateIceGathering(
            elapsedMs = if (resolved) maxOf(elapsed, ICE_GATHER_TIMEOUT_MS) else elapsed,
            timeoutMs = ICE_GATHER_TIMEOUT_MS,
            candidates = peer.gatheredCandidates.toList(),
            failed = failed && !relayOnlyError,
            errorCode = errorCode,
        )
        peer.iceGathering = result.status
        if (result.status == "pending") {
            refreshPeerMediaIce(peer)
            return
        }
        val terminal = result.status == "complete" || result.status == "timeout" ||
            result.status == "failed" || result.status == "udp_blocked"
        if (!terminal) return
        if (!peer.iceGatherEvaluated || peer.iceGatherMs == null) peer.iceGatherMs = elapsed
        peer.iceGatherEvaluated = true
        peer.iceGatherTimeoutJob?.cancel(); peer.iceGatherTimeoutJob = null
        if (result.status == "failed" || result.status == "timeout") {
            recordPeerIceFailure(peer, result.failure ?: FailureKind.ICE, "ice_gathering_${result.status}")
        }
        refreshPeerMediaIce(peer)
    }

    private fun refreshPeerMediaIce(peer: Peer) {
        if (peer.closed) return
        val prev = peer.mediaLast
        val now = System.currentTimeMillis()
        val media = PeerMediaDiagnostics(
            peerId = peer.id,
            iceConnectionState = iceStateName(peer.iceConnectionState),
            connectionState = linkState(peer.connectionState),
            selectedPair = prev?.selectedPair,
            transport = prev?.transport,
            localCandidateType = prev?.localCandidateType,
            remoteCandidateType = prev?.remoteCandidateType,
            candidateProtocol = prev?.candidateProtocol,
            iceGathering = peer.iceGathering,
            iceGatheringMs = peer.iceGatherMs,
            iceGatherError = peer.iceGatherError,
            restartCount = peer.iceRestarts,
            mediaVerified = prev?.mediaVerified ?: false,
            audio = prev?.audio ?: RtpCounters(),
            video = prev?.video ?: RtpCounters(),
            lastRtpAt = prev?.lastRtpAt,
            lastError = peer.iceGatherError ?: prev?.lastError,
            updatedAt = now,
        )
        publishPeerMedia(peer, media)
    }

    private fun publishPeerMedia(peer: Peer, media: PeerMediaDiagnostics) {
        if (peer.closed) return
        val prev = peer.mediaLast
        peer.mediaLast = media
        val changed = prev == null || prev.copy(updatedAt = 0L) != media.copy(updatedAt = 0L)
        if (!changed) return
        val ui = _ui.value
        publish(ui.copy(peerMedia = ui.peerMedia + (peer.id to media)))
    }

    private fun recordPeerIceFailure(peer: Peer, failure: FailureKind, detail: String) {
        if (peer.closed) return
        val key = "${failure.wire}:$detail"
        if (peer.mediaFailureReported == key) return
        peer.mediaFailureReported = key
        val t = peer.mediaLast?.transport ?: TransportId.WEBRTC_P2P_UDP
        val mapped = when (failure) {
            FailureKind.TIMEOUT -> FailureKind.TIMEOUT
            FailureKind.RELAY_UNAVAILABLE -> FailureKind.RELAY_UNAVAILABLE
            FailureKind.UDP_BLOCKED -> FailureKind.UDP_BLOCKED
            else -> FailureKind.ICE
        }
        try {
            TransportRuntime.recordMediaObservation(
                service = AtiService.VOICE,
                transport = t,
                ok = false,
                failure = mapped,
                timeout = failure == FailureKind.TIMEOUT,
                instability = peer.iceRestarts,
                detail = detail,
            )
            if (_ui.value.sharerUserId != null) {
                TransportRuntime.recordMediaObservation(
                    service = AtiService.SCREEN,
                    transport = t,
                    ok = false,
                    failure = mapped,
                    timeout = failure == FailureKind.TIMEOUT,
                    instability = peer.iceRestarts,
                    detail = detail,
                )
            }
        } catch (_: Throwable) {
        }
    }

    // ------------------------------------------------------------------ DTLS-SRTP diagnostics

    private suspend fun fetchEncryptionInfo(pc: PeerConnection): PeerMediaEncryption = suspendCancellableCoroutine { cont ->
        val (_, claim) = once()
        try {
            pc.getStats { report ->
                if (claim()) {
                    val info = try {
                        parsePeerMediaEncryption(rtcEntries(report))
                    } catch (_: Throwable) {
                        PeerMediaEncryption("unverified")
                    }
                    if (cont.isActive) cont.resume(info)
                }
            }
        } catch (_: Throwable) {
            if (claim() && cont.isActive) cont.resume(PeerMediaEncryption("unverified"))
        }
    }

    private fun publishPeerEncryption(peer: Peer, info: PeerMediaEncryption) {
        if (peer.closed) return
        if (peer.encryptionLast == info) return
        peer.encryptionLast = info
        val ui = _ui.value
        publish(ui.copy(peerEncryption = ui.peerEncryption + (peer.id to info)))
    }

    private fun resetPeerEncryption(peer: Peer) {
        peer.encryptionProbeJob?.cancel(); peer.encryptionProbeJob = null
        peer.encryptionProbeStarted = false
        peer.encryptionAttempts = 0
        val prev = peer.encryptionLast
        if (prev != null && prev.status != "unverified") {
            publishPeerEncryption(peer, PeerMediaEncryption("unverified"))
        }
    }

    private fun startEncryptionProbe(peer: Peer) {
        if (peer.closed) return
        peer.encryptionProbeJob?.cancel()
        peer.encryptionProbeJob = scope.launch {
            val delays = longArrayOf(0L, 300L, 700L, 1500L, 2500L)
            val maxAttempts = 5
            try {
                while (isActive && !peer.closed && peer.encryptionAttempts < maxAttempts) {
                    val delayMs = delays[minOf(peer.encryptionAttempts, delays.size - 1)]
                    if (delayMs > 0) delay(delayMs)
                    if (peer.closed) break
                    val info = fetchEncryptionInfo(peer.pc)
                    if (peer.closed) break
                    peer.encryptionAttempts += 1
                    publishPeerEncryption(peer, info)
                    val state = peer.connectionState
                    val retryable = info.status == "pending" || info.status == "unverified"
                    if (!(retryable && (state == PeerConnection.PeerConnectionState.CONNECTED ||
                            state == PeerConnection.PeerConnectionState.CONNECTING))
                    ) break
                }
            } finally {
                // Allow a later reconnect to start a fresh probe.
                if (!peer.closed && peer.encryptionAttempts >= maxAttempts) {
                    peer.encryptionProbeStarted = false
                }
            }
        }
    }

    // ------------------------------------------------------------------ media health & observations

    private fun recordMediaFailure(
        peer: Peer,
        detail: String,
        transportOverride: TransportId? = null,
        failure: FailureKind = FailureKind.ICE,
        dedupeKey: String = detail,
        timeout: Boolean = failure == FailureKind.TIMEOUT,
    ) {
        if (peer.closed) return
        if (peer.mediaFailureReported == dedupeKey) return
        peer.mediaFailureReported = dedupeKey
        val t = transportOverride ?: peer.mediaLastTransport ?: TransportId.WEBRTC_P2P_UDP
        try {
            TransportRuntime.recordMediaObservation(
                service = AtiService.VOICE,
                transport = t,
                ok = false,
                failure = failure,
                timeout = timeout,
                instability = peer.iceRestarts,
                detail = detail,
            )
            if (_ui.value.sharerUserId != null) {
                TransportRuntime.recordMediaObservation(
                    service = AtiService.SCREEN,
                    transport = t,
                    ok = false,
                    failure = failure,
                    timeout = timeout,
                    instability = peer.iceRestarts,
                    detail = detail,
                )
            }
        } catch (_: Throwable) {
        }
    }

    private fun applyMediaStats(peer: Peer, parsed: ParsedPeerMediaReport) {
        if (peer.closed) return
        publishPeerEncryption(peer, parsed.encryption)
        val now = System.currentTimeMillis()
        val prev = peer.mediaPrev
        val dtSec = if (prev != null) maxOf(0.001, (now - prev.at) / 1000.0) else 0.0
        val audioPackets = parsed.audio.packetsSent + parsed.audio.packetsReceived
        val audioBytes = parsed.audio.bytesSent + parsed.audio.bytesReceived
        val videoPackets = parsed.video.packetsSent + parsed.video.packetsReceived
        val videoBytes = parsed.video.bytesSent + parsed.video.bytesReceived

        val audioDeltaBytes = if (prev != null) maxOf(0L, audioBytes - prev.audioBytes) else 0L
        val videoDeltaBytes = if (prev != null) maxOf(0L, videoBytes - prev.videoBytes) else 0L
        val audioDeltaLost = if (prev != null) maxOf(0L, parsed.audio.packetsLost - prev.audioLost) else 0L
        val audioDeltaReceived = if (prev != null) maxOf(0L, parsed.audio.packetsReceived - prev.audioReceived) else 0L
        val videoDeltaLost = if (prev != null) maxOf(0L, parsed.video.packetsLost - prev.videoLost) else 0L
        val videoDeltaReceived = if (prev != null) maxOf(0L, parsed.video.packetsReceived - prev.videoReceived) else 0L
        fun lossRatio(lost: Long, received: Long): Double? {
            val total = lost + received
            return if (total > 0) minOf(1.0, lost.toDouble() / total) else null
        }
        val audioLoss = lossRatio(audioDeltaLost, audioDeltaReceived)
        val videoLoss = lossRatio(videoDeltaLost, videoDeltaReceived)
        val audioThroughput = if (prev != null && dtSec > 0) audioDeltaBytes * 8.0 / (dtSec * 1000.0) else null
        val videoThroughput = if (prev != null && dtSec > 0) videoDeltaBytes * 8.0 / (dtSec * 1000.0) else null

        val audio = RtpCounters(
            bytesSent = parsed.audio.bytesSent,
            bytesReceived = parsed.audio.bytesReceived,
            packetsSent = parsed.audio.packetsSent,
            packetsReceived = parsed.audio.packetsReceived,
            packetsLost = parsed.audio.packetsLost,
            jitterMs = parsed.audio.jitterMs,
            packetLoss = audioLoss,
            throughputKbps = audioThroughput,
        )
        val video = RtpCounters(
            bytesSent = parsed.video.bytesSent,
            bytesReceived = parsed.video.bytesReceived,
            packetsSent = parsed.video.packetsSent,
            packetsReceived = parsed.video.packetsReceived,
            packetsLost = parsed.video.packetsLost,
            jitterMs = parsed.video.jitterMs,
            packetLoss = videoLoss,
            throughputKbps = videoThroughput,
        )

        val totalPackets = audioPackets + videoPackets
        val totalBytes = audioBytes + videoBytes
        // Real RTP evidence only: signaling/ICE success never marks media healthy.
        val mediaVerified = isMediaVerified(parsed)
        val progressed = mediaVerified &&
            (prev == null || totalPackets > prev.totalPackets || totalBytes > prev.totalBytes)
        val lastRtpAt = if (progressed) now else (peer.mediaLast?.lastRtpAt ?: if (mediaVerified) now else null)

        peer.mediaPrev = MediaPrev(
            at = now,
            totalBytes = totalBytes,
            totalPackets = totalPackets,
            audioBytes = audioBytes,
            audioPackets = audioPackets,
            audioReceived = parsed.audio.packetsReceived,
            videoBytes = videoBytes,
            videoPackets = videoPackets,
            videoReceived = parsed.video.packetsReceived,
            audioLost = parsed.audio.packetsLost,
            videoLost = parsed.video.packetsLost,
        )

        val linked = peer.connectionState == PeerConnection.PeerConnectionState.CONNECTED
        val transport = parsed.mediaTransport
        val screenActive = _ui.value.sharerUserId != null
        var lastError: String? = peer.iceGatherError

        if (linked && parsed.candidatePairFailed) {
            lastError = "candidate_pair_failed"
            recordMediaFailure(peer, "candidate_pair_failed", transport)
        } else if (linked && progressed) {
            // Only fresh RTP progress clears a previously reported media
            // failure; frozen cumulative counters must not look like recovery.
            peer.mediaFailureReported = null
        }

        val audioProgressed = audioPackets > 0 && audioBytes > 0 &&
            (prev == null || audioPackets > prev.audioPackets || audioBytes > prev.audioBytes)
        val videoProgressed = videoPackets > 0 && videoBytes > 0 &&
            (prev == null || videoPackets > prev.videoPackets || videoBytes > prev.videoBytes)
        if (transport != null && linked && now - peer.mediaLastObsAt >= 1500L) {
            var recorded = false
            if (audioProgressed) {
                recorded = true
                try {
                    TransportRuntime.recordMediaObservation(
                        service = AtiService.VOICE,
                        transport = transport,
                        ok = true,
                        latencyMs = parsed.rttMs,
                        jitterMs = parsed.audio.jitterMs,
                        packetLoss = audioLoss,
                        throughputKbps = audioThroughput,
                        bytes = audioBytes,
                        packets = audioPackets,
                        instability = peer.iceRestarts,
                        detail = "rtp audio verified",
                    )
                } catch (_: Throwable) {
                }
            }
            if (screenActive && videoProgressed) {
                recorded = true
                try {
                    TransportRuntime.recordMediaObservation(
                        service = AtiService.SCREEN,
                        transport = transport,
                        ok = true,
                        latencyMs = parsed.rttMs,
                        jitterMs = parsed.video.jitterMs,
                        packetLoss = videoLoss,
                        throughputKbps = videoThroughput,
                        bytes = videoBytes,
                        packets = videoPackets,
                        instability = peer.iceRestarts,
                        detail = "rtp video verified",
                    )
                } catch (_: Throwable) {
                }
            }
            if (recorded) peer.mediaLastObsAt = now
        }

        // Connected but RTP counters stopped advancing: record one bounded
        // failure observation and request the single allowed stall restart.
        val stalled = linked && mediaVerified && lastRtpAt != null && now - lastRtpAt >= MEDIA_STALL_MS
        if (stalled) {
            lastError = "rtp_stall"
            val t = transport ?: peer.mediaLastTransport ?: TransportId.WEBRTC_P2P_UDP
            val stallKey = "rtp_stall:${t.wire}"
            recordMediaFailure(
                peer = peer,
                detail = "rtp_stall",
                transportOverride = t,
                failure = FailureKind.TIMEOUT,
                dedupeKey = stallKey,
            )
            if (shouldRestartForMediaStall(
                    now = now,
                    lastRtpAt = lastRtpAt,
                    mediaVerified = mediaVerified,
                    linked = linked,
                    mediaStallRestarts = peer.mediaStallRestarts,
                    iceRestarts = peer.iceRestarts,
                    stallMs = MEDIA_STALL_MS,
                    maxStallRestarts = 1,
                    maxIceRestarts = 2,
                )
            ) {
                peer.mediaStallRestarts += 1
                attemptRestart(peer)
                // beginPeerIceGathering clears the marker for the new ICE round;
                // keep stall dedupe until real RTP progress resumes.
                peer.mediaFailureReported = stallKey
            }
        }

        val media = PeerMediaDiagnostics(
            peerId = peer.id,
            iceConnectionState = iceStateName(peer.iceConnectionState),
            connectionState = linkState(peer.connectionState),
            selectedPair = parsed.selectedPair,
            transport = transport,
            localCandidateType = parsed.localCandidateType,
            remoteCandidateType = parsed.remoteCandidateType,
            candidateProtocol = parsed.candidateProtocol,
            iceGathering = peer.iceGathering,
            iceGatheringMs = peer.iceGatherMs,
            iceGatherError = peer.iceGatherError,
            restartCount = peer.iceRestarts,
            mediaVerified = mediaVerified,
            audio = audio,
            video = video,
            lastRtpAt = lastRtpAt,
            lastError = lastError,
            updatedAt = now,
        )
        if (transport != null) peer.mediaLastTransport = transport
        publishPeerMedia(peer, media)
    }

    private fun pollStats() {
        val active = peers.values.filter { !it.closed && it.connectionState == PeerConnection.PeerConnectionState.CONNECTED }
        if (active.isEmpty()) {
            latestLocalLevel = 0.0
            latestRemoteLevels.clear()
            refreshSpeaking()
            return
        }
        for (peer in active) {
            try {
                peer.pc.getStats { report ->
                    if (report == null || peer.closed) return@getStats
                    var local = 0.0
                    var remote = 0.0
                    for (s in report.statsMap.values) {
                        val kind = s.members["kind"] as? String
                        val level = (s.members["audioLevel"] as? Number)?.toDouble() ?: continue
                        if (s.type == "media-source" && kind == "audio") {
                            if (level > local) local = level
                        } else if (s.type == "inbound-rtp" && kind == "audio") {
                            if (level > remote) remote = level
                        }
                    }
                    val parsed = try { parseMediaStats(report) } catch (_: Throwable) { null }
                    scope.launch {
                        if (peer.closed) return@launch
                        latestRemoteLevels[peer.id] = remote
                        if (local > latestLocalLevel || local == 0.0) {
                            latestLocalLevel = local
                        }
                        if (parsed != null) applyMediaStats(peer, parsed)
                        refreshSpeaking()
                    }
                }
            } catch (_: Throwable) {
            }
        }
    }

    private fun refreshSpeaking() {
        val myId = host.voiceMyId()
        val set = HashSet<String>()
        if (!(mutedPref || deafened) && latestLocalLevel > SPEAKING_THRESHOLD && myId != null && confirmedChannelId != null) {
            set.add(myId)
        }
        if (!deafened) {
            for ((pid, lvl) in latestRemoteLevels) {
                if (lvl > SPEAKING_THRESHOLD && peers.containsKey(pid)) set.add(pid)
            }
        }
        if (set != lastSpeaking) {
            lastSpeaking = set
            publish(_ui.value.copy(speaking = set))
        }
    }

    private fun publish(state: VoiceUiState) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            _ui.value = state
        } else {
            Handler(Looper.getMainLooper()).post { _ui.value = state }
        }
    }
}
