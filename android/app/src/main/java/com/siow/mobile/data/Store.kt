package com.siow.mobile.data

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.SystemClock
import com.siow.mobile.service.Notifier
import com.siow.mobile.service.SiowConnectionService
import com.siow.mobile.util.PickedFile
import com.siow.mobile.util.Strings
import com.siow.mobile.voice.VoiceEngine
import com.siow.mobile.voice.VoiceProfile
import com.siow.mobile.voice.voiceProfileFor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * Tracks the active default network across ConnectivityManager handover
 * callback races. onAvailable(new) can be delivered before onLost(old); only
 * callbacks for the current default network may change online/offline state.
 */
class DefaultNetworkTracker {
    private var current: Any? = null

    @Synchronized
    fun onAvailable(network: Any) {
        current = network
    }

    @Synchronized
    fun onLost(network: Any): Boolean {
        if (current != network) return false
        current = null
        return true
    }

    @Synchronized
    fun isCurrent(network: Any): Boolean = current == network
}

/**
 * Single source of truth for the Android client: session lifecycle, WebSocket
 * event reduction, optimistic message queue, unread counters, social graph,
 * music state and the WebRTC voice engine. All state mutation happens on the
 * main dispatcher so Compose collectors and WebRTC callbacks stay consistent.
 */
class Store(
    context: Context,
    val prefs: Prefs,
    val scope: CoroutineScope,
) {
    companion object {
        private const val PAGE_SIZE = 50
        private const val MESSAGE_ACK_TIMEOUT_MS = 12_000L
        private const val TYPING_REFRESH_MS = 3_000L
        private const val TYPING_STOP_DELAY_MS = 4_500L
        private const val TYPING_EXPIRY_MS = 5_600L
        private const val ICE_TTL_MS = 4 * 60 * 1000L
    }

    private val appContext: Context = context.applicationContext

    private val _state = MutableStateFlow(
        AppState(
            language = prefs.language,
            serverUrl = Endpoints.startupServerField(prefs.serverUrl, Endpoints.CONFIGURED_PREFILL),
            lastUsername = prefs.lastUsername,
            keepAlive = prefs.keepAliveInBackground,
            notificationsEnabled = prefs.notificationsEnabled,
            voiceQuality = prefs.voiceQuality,
        )
    )
    val state: StateFlow<AppState> = _state.asStateFlow()

    private val _messages = MutableStateFlow<Map<String, ChannelMessages>>(emptyMap())
    val messages: StateFlow<Map<String, ChannelMessages>> = _messages.asStateFlow()

    private val _dmMessages = MutableStateFlow<Map<String, DmMessages>>(emptyMap())
    val dmMessages: StateFlow<Map<String, DmMessages>> = _dmMessages.asStateFlow()

    val notifier = Notifier(appContext)
    val downloads = DownloadManager(appContext, scope) { api }

    @Volatile
    private var api: ApiClient? = null

    @Volatile
    private var probeSeq: Long = 0L

    private val tempId = AtomicLong(0)
    private val toastSeq = AtomicLong(0)
    private val musicSearchSeq = AtomicLong(0)

    // pending message ack tracking
    private val sentPending: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val ackJobs = HashMap<String, Job>()
    private val dmSentPending: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val dmAckJobs = HashMap<String, Job>()

    // typing leases
    private val ownTypingSent = HashMap<String, Long>()
    private val ownTypingStop = HashMap<String, Job>()
    private val ownDmTypingSent = HashMap<String, Long>()
    private val ownDmTypingStop = HashMap<String, Job>()
    private val typingExpiry = HashMap<String, Job>()
    private val dmTypingExpiry = HashMap<String, Job>()

    private val readInFlight: MutableSet<String> = ConcurrentHashMap.newKeySet()

    @Volatile
    private var lastMusicChannelId: String? = null

    private var accessRefreshRunning = false
    private var accessRefreshQueued = false
    private var booted = false

    /** Short-lived ICE/TURN credentials fetched from the server for voice calls. */
    @Volatile private var iceServers: List<IceServerConfig> = emptyList()
    @Volatile private var iceServersFetchedAt = 0L
    private var iceRefreshJob: Job? = null

    // adaptive transport intelligence runtime
    private var atiTickerJob: Job? = null
    private var atiPublishJob: Job? = null
    private var atiProbeInFlight = false
    private var netCallbackRegistered = false
    @Volatile private var lastNetworkOnline: Boolean? = null
    private val networkTracker = DefaultNetworkTracker()
    /** Per-channel in-flight client id, retry jobs and bounded attempt counters. */
    private val httpChannelInFlight = ConcurrentHashMap<String, String>()
    private val httpChannelRetryJobs = ConcurrentHashMap<String, Job>()
    private val httpChannelAttempts = ConcurrentHashMap<String, Int>()
    private val httpDmInFlight: MutableSet<String> = ConcurrentHashMap.newKeySet()

    // ------------------------------------------------------------------ voice engine wiring

    private val voiceHost = object : VoiceEngine.Host {
        override fun voiceSendWs(obj: JSONObject): Boolean = ws.send(obj)
        override fun voiceMyId(): String? = _state.value.me?.id
        override fun voiceOnline(): Boolean = _state.value.connection.status == ConnStatus.ONLINE
        override fun voiceProfile(): VoiceProfile = voiceProfileFor(prefs.voiceQuality)
        override fun voicePrefs(muted: Boolean, deafened: Boolean) {
            prefs.voiceMuted = muted
            prefs.voiceDeafened = deafened
        }
        override fun voiceIceServers(): List<IceServerConfig> = iceServers
        override fun voiceRefreshIceServers() {
            refreshIceServers()
        }
    }
    val voice: VoiceEngine = VoiceEngine(appContext, scope, voiceHost)

    // ------------------------------------------------------------------ websocket

    private val wsListener = object : WsClient.Listener {
        override fun onWsConnecting(attempt: Int) {
            _state.update { s ->
                if (s.phase != Phase.MAIN) s
                else s.copy(
                    connection = s.connection.copy(
                        status = if (s.connection.everConnected) ConnStatus.RECONNECTING else ConnStatus.CONNECTING,
                        attempt = if (s.connection.everConnected) maxOf(0, attempt - 1) else 0,
                        reason = null,
                    )
                )
            }
        }

        override fun onWsOpen() {}

        override fun onWsEvent(event: JSONObject) {
            handleEvent(event)
        }

        override fun onWsLatency(ms: Long) {
            _state.update { s -> s.copy(connection = s.connection.copy(latencyMs = ms)) }
            scheduleAtiPublish()
        }

        override fun onWsDisconnected(reason: String, attempt: Int, retryDelayMs: Long) {
            val s = _state.value
            if (s.phase != Phase.MAIN) return
            voice.onWsDown()
            clearTypingState()
            _state.update {
                it.copy(
                    connection = it.connection.copy(
                        status = ConnStatus.RECONNECTING,
                        attempt = attempt,
                        reason = reason,
                        retryAtMs = SystemClock.elapsedRealtime() + retryDelayMs,
                    ),
                    typing = emptyMap(),
                    dmTyping = emptyMap(),
                )
            }
            // The WSS observation was already recorded by WsClient; probing HTTPS
            // arms the messaging/files fallback path with a real request.
            probeHttps()
            scheduleAtiPublish()
        }
    }

    private val ws = WsClient(scope, wsListener)

    init {
        TransportRuntime.subscribeDiagnostics { scheduleAtiPublish() }
        TransportRuntime.subscribeSelection { decision -> onAtiSelection(decision) }
        registerNetworkMonitoring()
    }

    // ------------------------------------------------------------------ adaptive transports

    private fun registerNetworkMonitoring() {
        if (netCallbackRegistered) return
        try {
            val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            val request = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    networkTracker.onAvailable(network)
                    val caps = try { cm.getNetworkCapabilities(network) } catch (_: Throwable) { null }
                    val event = when {
                        caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true -> NetworkEvent.WIFI
                        caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true -> NetworkEvent.CELLULAR
                        else -> NetworkEvent.ONLINE
                    }
                    lastNetworkOnline = true
                    scope.launch { onNetworkAvailable(event) }
                }

                override fun onLost(network: Network) {
                    // During Wi-Fi/mobile handover the replacement network may
                    // become available before the old one's onLost is delivered.
                    if (!networkTracker.onLost(network)) return
                    lastNetworkOnline = false
                    scope.launch {
                        try {
                            TransportRuntime.noteNetworkEvent(NetworkEvent.OFFLINE)
                        } catch (_: Throwable) {
                        }
                        scheduleAtiPublish()
                    }
                }

                override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                    if (caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return
                    if (!networkTracker.isCurrent(network)) return
                    lastNetworkOnline = false
                    scope.launch {
                        try {
                            TransportRuntime.noteNetworkEvent(NetworkEvent.OFFLINE)
                        } catch (_: Throwable) {
                        }
                        scheduleAtiPublish()
                    }
                }
            })
            netCallbackRegistered = true
        } catch (_: Throwable) {
            // Network callbacks are best-effort; transport observations still work.
        }
    }

    private fun onNetworkAvailable(event: NetworkEvent) {
        if (_state.value.phase != Phase.MAIN) return
        try {
            TransportRuntime.noteNetworkEvent(event)
        } catch (_: Throwable) {
        }
        if (!ws.isOpen) ws.reconnectNow()
        probeHttps()
        try {
            voice.onNetworkResume()
        } catch (_: Throwable) {
        }
        scheduleAtiPublish()
    }

    private fun configuredTurnUrls(): List<String> =
        iceServers.flatMap { it.urls }
            .map { it.trim() }
            .filter { it.startsWith("turn:", true) || it.startsWith("turns:", true) }

    /** Recompute transport capabilities from the current endpoint + configured ICE list. */
    private fun syncAtiCapabilities() {
        val baseUrl = _state.value.session?.serverUrl ?: api?.baseUrl ?: return
        val turnUrls = configuredTurnUrls()
        TransportRuntime.configureForEndpoint(
            TransportRuntime.EndpointTransportConfig(
                baseUrl = baseUrl,
                turnUrls = turnUrls,
                // TURN is only eligible when explicitly configured (server-provided
                // ICE list). Default self-hosted installs have no relay.
                relayAuthorized = turnUrls.isNotEmpty(),
                webrtc = true,
            )
        )
    }

    private fun startAtiRuntime(baseUrl: String) {
        atiTickerJob?.cancel(); atiTickerJob = null
        atiPublishJob?.cancel(); atiPublishJob = null
        TransportRuntime.reset()
        syncAtiCapabilities()
        scheduleAtiPublish()
        atiTickerJob = scope.launch {
            while (isActive) {
                delay(1000)
                if (_state.value.phase != Phase.MAIN) continue
                onAtiTick()
            }
        }
    }

    private fun stopAtiRuntime() {
        atiTickerJob?.cancel(); atiTickerJob = null
        atiPublishJob?.cancel(); atiPublishJob = null
        atiProbeInFlight = false
        for (job in httpChannelRetryJobs.values) job.cancel()
        httpChannelRetryJobs.clear()
        httpChannelInFlight.clear()
        httpChannelAttempts.clear()
        httpDmInFlight.clear()
    }

    private fun scheduleAtiPublish() {
        if (atiPublishJob?.isActive == true) return
        atiPublishJob = scope.launch {
            delay(60)
            atiPublishJob = null
            if (_state.value.phase != Phase.MAIN) return@launch
            val snap = try { TransportRuntime.snapshot() } catch (_: Throwable) { return@launch }
            _state.update { st ->
                if (st.phase != Phase.MAIN) st else st.copy(ati = snap)
            }
        }
    }

    private fun probeHttps() {
        val a = api ?: return
        if (atiProbeInFlight) return
        atiProbeInFlight = true
        scope.launch {
            try {
                io { a.transportProbe() }
            } catch (_: Throwable) {
            } finally {
                atiProbeInFlight = false
                scheduleAtiPublish()
            }
        }
    }

    private fun onAtiTick() {
        if (_state.value.phase != Phase.MAIN) return
        val probes = try { TransportRuntime.tick() } catch (_: Throwable) { emptyList() }
        if (_state.value.foreground && lastNetworkOnline != false) {
            for (req in probes) {
                if (req.transport == TransportId.HTTPS) {
                    if (api == null || atiProbeInFlight) continue
                    TransportRuntime.markProbe(req)
                    probeHttps()
                    break
                }
                if (req.transport == TransportId.WSS) {
                    TransportRuntime.markProbe(req)
                    if (req.kind == "preferred_recovery" && !ws.isOpen) ws.reconnectNow()
                }
                // Media probes are intentionally not synthesized: voice/screen health
                // only ever comes from verified RTP stats in VoiceEngine.
            }
        }
        scheduleAtiPublish()
    }

    private fun onAtiSelection(decision: SelectionDecision) {
        scope.launch {
            if (_state.value.phase != Phase.MAIN) return@launch
            if (decision.service == AtiService.MESSAGING) {
                if (decision.transport == TransportId.HTTPS) {
                    flushPendingOverHttp()
                } else if (decision.transport == TransportId.WSS && ws.isOpen) {
                    resendPending()
                    resendPendingDms()
                }
            }
            scheduleAtiPublish()
        }
    }

    private fun flushPendingOverHttp() {
        for ((channelId, cm) in _messages.value) {
            if (cm.list.any { it.sendState == SendState.PENDING && !isServerId(it.id) }) {
                flushChannelOverHttp(channelId)
            }
        }
        for (dm in _dmMessages.value.values) {
            for (m in dm.list) {
                if (m.sendState == SendState.PENDING && !isServerId(m.id)) sendPendingDmOverWs(m)
            }
        }
    }

    private fun shouldUseHttpMessaging(): Boolean {
        val d = try { TransportRuntime.decision(AtiService.MESSAGING) } catch (_: Throwable) { null }
        return d?.transport == TransportId.HTTPS
    }

    private fun findPendingMessage(clientId: String): Message? {
        for (cm in _messages.value.values) {
            val msg = cm.list.firstOrNull { !isServerId(it.id) && it.clientId == clientId } ?: continue
            if (msg.sendState == SendState.PENDING) return msg
        }
        return null
    }

    /**
     * HTTPS fallback is strict per-channel FIFO (mirrors the desktop store):
     * only the oldest pending message is sent, a bounded jittered retry keeps
     * the channel reservation while waiting, and a successful send drains the
     * next pending row. Stable client_id makes POST retries idempotent.
     */
    private fun flushChannelOverHttp(channelId: String) {
        val a = api ?: return
        if (!shouldUseHttpMessaging()) return
        if (httpChannelInFlight.containsKey(channelId)) return
        if (httpChannelRetryJobs.containsKey(channelId)) return
        val pending = _messages.value[channelId]?.list
            ?.filter { it.sendState == SendState.PENDING && !isServerId(it.id) && it.clientId.isNotEmpty() }
            ?: return
        val msg = pending.minByOrNull { it.id } ?: return
        val clientId = msg.clientId
        sentPending.remove(clientId)
        ackJobs.remove(clientId)?.cancel()
        httpChannelInFlight[channelId] = clientId
        scope.launch {
            try {
                val saved = io {
                    a.sendMessageHttp(
                        channelId,
                        msg.content,
                        clientId,
                        msg.attachments.map { it.id },
                        msg.replyToId,
                    )
                }
                if (api !== a) return@launch
                upsertMessage(saved)
                httpChannelAttempts.remove(clientId)
                httpChannelInFlight.remove(channelId, clientId)
                // Drain the next pending row without blocking the main thread.
                if (shouldUseHttpMessaging()) {
                    scope.launch { flushChannelOverHttp(channelId) }
                }
            } catch (e: Throwable) {
                if (api !== a) return@launch
                if (handleAuthError(e)) {
                    httpChannelInFlight.remove(channelId, clientId)
                    return@launch
                }
                val retryable = e is NetworkException ||
                    (e is ApiException && (e.status >= 500 || e.status == 429 || e.status == 408))
                val attempts = (httpChannelAttempts[clientId] ?: 0) + 1
                httpChannelAttempts[clientId] = attempts
                val delayMs = if (retryable) channelHttpRetryDelayMs(attempts, Math.random()) else null
                if (delayMs != null) {
                    // Keep the per-channel reservation while waiting so later
                    // messages in this channel cannot overtake the failed one.
                    val job = scope.launch {
                        delay(delayMs)
                        httpChannelRetryJobs.remove(channelId)
                        if (api !== a || _state.value.phase != Phase.MAIN) return@launch
                        if (httpChannelInFlight[channelId] != clientId) return@launch
                        httpChannelInFlight.remove(channelId, clientId)
                        val found = findPendingMessage(clientId)
                        if (found == null) {
                            if (shouldUseHttpMessaging()) flushChannelOverHttp(channelId)
                            return@launch
                        }
                        if (ws.isOpen && TransportRuntime.decision(AtiService.MESSAGING).transport != TransportId.HTTPS) {
                            sendPendingOverWs(found)
                        } else {
                            flushChannelOverHttp(channelId)
                        }
                    }
                    httpChannelRetryJobs[channelId] = job
                } else {
                    httpChannelAttempts.remove(clientId)
                    httpChannelInFlight.remove(channelId, clientId)
                    markMessageError(clientId, errorText(e))
                    // The head failed permanently; release the channel so newer
                    // pending messages can still use the HTTPS fallback.
                    if (api === a && shouldUseHttpMessaging()) flushChannelOverHttp(channelId)
                }
            }
        }
    }

    private fun sendDmOverHttp(msg: DmMessage) {
        val a = api ?: return
        val clientId = msg.clientId
        if (clientId.isEmpty()) return
        if (!httpDmInFlight.add(clientId)) return
        dmSentPending.remove(clientId)
        dmAckJobs.remove(clientId)?.cancel()
        scope.launch {
            try {
                val saved = io {
                    a.sendDmHttp(msg.conversationId, msg.content, clientId, msg.attachments.map { it.id })
                }
                if (api !== a) return@launch
                upsertDmMessage(saved)
                val existing = _state.value.dms.firstOrNull { it.id == saved.conversationId }
                if (existing != null) {
                    updateDmConversation(
                        existing.copy(lastMessage = saved, lastMessageAt = saved.createdAt),
                        true,
                    )
                }
            } catch (e: Throwable) {
                if (api !== a) return@launch
                if (!handleAuthError(e)) markDmError(clientId, errorText(e))
            } finally {
                httpDmInFlight.remove(clientId)
            }
        }
    }

    // ------------------------------------------------------------------ helpers

    private fun s(key: String, vararg args: Pair<String, Any?>): String = Strings.t(_state.value.language, key, *args)

    fun str(key: String, vararg args: Pair<String, Any?>): String = s(key, *args)

    /** Absolute, token-authenticated URL for a server file path (attachments, emoji, avatars). */
    fun fileUrl(path: String?): String? {
        val p = path?.takeIf { it.isNotBlank() } ?: return null
        return api?.fileUrl(p)
    }

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    private fun isoNow(): String = Instant.now().toString()

    private fun reqApi(): ApiClient = api ?: throw NetworkException("not connected")

    private fun clearIceServers() {
        iceServers = emptyList()
        iceServersFetchedAt = 0L
        iceRefreshJob?.cancel()
        iceRefreshJob = null
    }

    /**
     * Fetch short-lived Cloudflare Realtime TURN credentials. Older self-hosted
     * servers without `/api/voice/ice-servers` (404) or transient failures are
     * ignored so voice falls back to the default STUN servers.
     */
    private fun refreshIceServers(force: Boolean = false) {
        if (!force && iceServers.isNotEmpty() &&
            SystemClock.elapsedRealtime() - iceServersFetchedAt < ICE_TTL_MS
        ) return
        if (iceRefreshJob?.isActive == true) return
        val a = api ?: return
        iceRefreshJob = scope.launch {
            try {
                val servers = io { a.iceServers() }
                if (api === a && servers.isNotEmpty()) {
                    iceServers = servers
                    iceServersFetchedAt = SystemClock.elapsedRealtime()
                }
            } catch (_: Throwable) {
                // Keep cached credentials (if any) or fall back to default STUN.
            } finally {
                // Self-hosted servers without /api/voice/ice-servers (404) leave
                // the list empty, so TURN stays unsupported and P2P is used.
                if (api === a) syncAtiCapabilities()
            }
        }
    }

    fun toast(kind: ToastKind, text: String) {
        if (text.isBlank()) return
        val id = toastSeq.incrementAndGet()
        _state.update { it.copy(toasts = (it.toasts + Toast(id, kind, text)).takeLast(4)) }
        scope.launch {
            delay(6000)
            dismissToast(id)
        }
    }

    fun dismissToast(id: Long) {
        _state.update { st -> st.copy(toasts = st.toasts.filterNot { it.id == id }) }
    }

    fun errorText(e: Throwable): String {
        val lang = _state.value.language
        return when (e) {
            is Endpoints.UrlError -> when (e.code) {
                "empty" -> Strings.t(lang, "err_url_empty")
                "insecure" -> Strings.t(lang, "err_url_insecure")
                else -> Strings.t(lang, "err_url_invalid")
            }
            is NetworkException -> Strings.t(lang, "err_network")
            is ApiException -> {
                val m = e.message?.trim().orEmpty()
                val inviteKey = inviteErrorKey(e)
                when {
                    e.status == 413 -> Strings.t(lang, "err_file_too_large")
                    e.status == 429 || (e.retryAfterSecs != null && e.retryAfterSecs > 0) -> {
                        if (e.retryAfterSecs != null && e.retryAfterSecs > 0) {
                            Strings.t(lang, "err_rate_limited", "n" to e.retryAfterSecs)
                        } else Strings.t(lang, "err_rate_limited_short")
                    }
                    e.status == 401 && (m.contains("password", true) || m.contains("unauthorized", true)) ->
                        Strings.t(lang, "err_invalid_credentials")
                    inviteKey != null -> Strings.t(lang, inviteKey)
                    else -> m.ifEmpty { Strings.t(lang, "err_generic") }
                }
            }
            else -> e.message?.trim()?.takeIf { it.isNotEmpty() } ?: Strings.t(lang, "err_generic")
        }
    }

    private fun inviteErrorKey(e: ApiException): String? {
        when (e.code) {
            "invite_invalid" -> return "err_invite_invalid"
            "invite_expired" -> return "err_invite_expired"
            "invite_revoked" -> return "err_invite_revoked"
            "invite_used" -> return "err_invite_used"
            "invite_wrong_environment" -> return "err_invite_wrong_server"
        }
        val m = e.message?.lowercase().orEmpty()
        if (m.isEmpty()) return null
        if (m.contains("different server") || m.contains("different environment")) return "err_invite_wrong_server"
        if (!m.contains("invitation") && !m.contains("invite")) return null
        return when {
            m.contains("expired") -> "err_invite_expired"
            m.contains("revoked") -> "err_invite_revoked"
            m.contains("already been used") -> "err_invite_used"
            else -> "err_invalid_invite"
        }
    }

    private fun isAuthError(e: Throwable): Boolean = e is ApiException && e.status == 401

    /** Returns true when the error was an auth failure that has been handled. */
    private fun handleAuthError(e: Throwable): Boolean {
        if (isAuthError(e)) {
            if (_state.value.phase == Phase.MAIN) {
                failSession(Strings.t(_state.value.language, "err_session_revoked"))
            }
            return true
        }
        return false
    }

    private fun briefJson(b: UserBrief): String = JSONObject()
        .put("id", b.id)
        .put("username", b.username)
        .put("display_name", b.displayName)
        .put("avatar_color", b.avatarColor)
        .put("avatar_url", b.avatarUrl ?: JSONObject.NULL)
        .put("accent_color", b.accentColor ?: JSONObject.NULL)
        .toString()

    private fun baseMainState(s: AppState): AppState = s.copy(
        session = null,
        me = null,
        server = null,
        users = emptyList(),
        channels = emptyList(),
        roles = emptyList(),
        activeChannelId = null,
        viewingChannelId = null,
        activeDmId = null,
        viewingDmId = null,
        unread = emptyMap(),
        unreadInfo = emptyMap(),
        mentionable = emptyMap(),
        emojis = emptyList(),
        typing = emptyMap(),
        dmTyping = emptyMap(),
        friends = FriendsSnapshot(),
        dms = emptyList(),
        myProfile = null,
        profileLimits = parseProfileLimits(null),
        badges = emptyList(),
        gifConfigured = false,
        gifProvider = null,
        music = emptyMap(),
        musicErrors = emptyMap(),
        musicSearch = emptyMap(),
        voiceRoom = VoiceSnapshot.EMPTY,
        pins = emptyMap(),
        globalPerms = emptyList(),
        channelDefaults = emptyList(),
        loginError = null,
        loginBusy = false,
        highlightMessageId = null,
        ati = null,
    )

    // ------------------------------------------------------------------ session lifecycle

    fun boot() {
        if (booted) return
        booted = true
        _state.update { it.copy(booted = true) }
        val savedEndpoint = Endpoints.normalizeStoredEndpoint(prefs.serverUrl)
        val token = prefs.token
        val saved = parseJsonObject(prefs.sessionUserJson ?: "")
        val brief = if (token != null) parseBrief(saved) else null
        if (savedEndpoint != null && token != null && brief != null) {
            startSession(savedEndpoint, token, brief, prefs.sessionServerName.ifEmpty { "Siow" }, null)
            return
        }
        // No valid saved endpoint/session: show onboarding/auth. A configured
        // build prefill (or saved endpoint) is only displayed, never silently
        // contacted unless it is an actual saved user endpoint.
        val field = Endpoints.startupServerField(savedEndpoint, Endpoints.CONFIGURED_PREFILL)
        _state.update {
            it.copy(
                phase = Phase.LOGIN,
                lastUsername = prefs.lastUsername,
                serverUrl = field,
                probe = null,
                probeError = null,
                probeBusy = false,
                probeUrl = "",
            )
        }
        if (savedEndpoint != null) probeServer(savedEndpoint)
    }

    private fun startSession(serverUrl: String, token: String, brief: UserBrief, serverName: String, me: User?) {
        val baseUrl = try {
            Endpoints.normalizeServerUrl(serverUrl)
        } catch (e: Throwable) {
            prefs.clearSession()
            _state.update { st ->
                baseMainState(st).copy(
                    phase = Phase.LOGIN,
                    session = null,
                    serverUrl = Endpoints.startupServerField(prefs.serverUrl, Endpoints.CONFIGURED_PREFILL),
                    loginError = errorText(e),
                    probe = null,
                    probeError = null,
                    probeBusy = false,
                    probeUrl = "",
                    connection = ConnectionState(status = ConnStatus.CONNECTING),
                )
            }
            return
        }
        ws.disconnect()
        voice.reset()
        clearIceServers()
        clearAllTimers()
        sentPending.clear()
        dmSentPending.clear()
        _messages.value = emptyMap()
        _dmMessages.value = emptyMap()
        val client = ApiClient(baseUrl, token)
        api = client
        startAtiRuntime(baseUrl)
        val sess = Session(baseUrl, token, brief, serverName)
        _state.update { st ->
            baseMainState(st).copy(
                phase = Phase.MAIN,
                session = sess,
                me = me,
                serverUrl = baseUrl,
                language = prefs.language,
                keepAlive = prefs.keepAliveInBackground,
                notificationsEnabled = prefs.notificationsEnabled,
                voiceQuality = prefs.voiceQuality,
                connection = ConnectionState(status = ConnStatus.CONNECTING, attempt = 0, everConnected = false),
            )
        }
        val wsUrl = try {
            Endpoints.wsUrl(baseUrl, token)
        } catch (e: Throwable) {
            failSession(errorText(e))
            return
        }
        ws.connect(wsUrl)
        // Prefetch TURN credentials so the first voice join usually finds them cached.
        refreshIceServers(force = true)
        if (prefs.keepAliveInBackground) {
            try {
                SiowConnectionService.start(appContext)
            } catch (_: Throwable) {
            }
        }
    }

    private fun clearAllTimers() {
        clearTypingState()
        ackJobs.values.forEach { it.cancel() }
        ackJobs.clear()
        dmAckJobs.values.forEach { it.cancel() }
        dmAckJobs.clear()
    }

    private fun clearTypingState() {
        ownTypingStop.values.forEach { it.cancel() }
        ownTypingStop.clear()
        ownTypingSent.clear()
        ownDmTypingStop.values.forEach { it.cancel() }
        ownDmTypingStop.clear()
        ownDmTypingSent.clear()
        typingExpiry.values.forEach { it.cancel() }
        typingExpiry.clear()
        dmTypingExpiry.values.forEach { it.cancel() }
        dmTypingExpiry.clear()
    }

    fun logout() {
        teardownSession(null)
    }

    private fun failSession(reason: String) {
        teardownSession(reason)
    }

    private fun teardownSession(reason: String?) {
        stopAtiRuntime()
        ws.disconnect()
        voice.reset()
        clearIceServers()
        TransportRuntime.reset()
        clearAllTimers()
        sentPending.clear()
        dmSentPending.clear()
        readInFlight.clear()
        _messages.value = emptyMap()
        _dmMessages.value = emptyMap()
        lastMusicChannelId = null
        val old = api
        api = null
        prefs.clearSession()
        try {
            SiowConnectionService.stop(appContext)
        } catch (_: Throwable) {
        }
        if (old != null) {
            scope.launch {
                try {
                    io { old.logout() }
                } catch (_: Throwable) {
                }
            }
        }
        val savedEndpoint = Endpoints.normalizeStoredEndpoint(prefs.serverUrl)
        val field = Endpoints.startupServerField(savedEndpoint, Endpoints.CONFIGURED_PREFILL)
        _state.update { st ->
            baseMainState(st).copy(
                phase = Phase.LOGIN,
                session = null,
                serverUrl = field,
                language = prefs.language,
                loginError = reason,
                loginBusy = false,
                lastUsername = prefs.lastUsername,
                keepAlive = prefs.keepAliveInBackground,
                notificationsEnabled = prefs.notificationsEnabled,
                probe = null,
                probeError = null,
                probeBusy = false,
                probeUrl = "",
                connection = ConnectionState(status = ConnStatus.CONNECTING),
            )
        }
        if (savedEndpoint != null) probeServer(savedEndpoint)
    }

    /**
     * Disconnect and forget the saved server choice, returning to the empty
     * onboarding form (or the optional build prefill, not contacted).
     */
    fun changeServer() {
        probeSeq += 1
        stopAtiRuntime()
        ws.disconnect()
        voice.reset()
        clearIceServers()
        TransportRuntime.reset()
        clearAllTimers()
        sentPending.clear()
        dmSentPending.clear()
        readInFlight.clear()
        _messages.value = emptyMap()
        _dmMessages.value = emptyMap()
        lastMusicChannelId = null
        val old = api
        api = null
        prefs.clearSession()
        prefs.clearServerUrl()
        try {
            SiowConnectionService.stop(appContext)
        } catch (_: Throwable) {
        }
        if (old != null) {
            scope.launch {
                try {
                    io { old.logout() }
                } catch (_: Throwable) {
                }
            }
        }
        val field = Endpoints.startupServerField(null, Endpoints.CONFIGURED_PREFILL)
        _state.update { st ->
            baseMainState(st).copy(
                phase = Phase.LOGIN,
                session = null,
                me = null,
                server = null,
                serverUrl = field,
                language = prefs.language,
                loginError = null,
                loginBusy = false,
                lastUsername = prefs.lastUsername,
                keepAlive = prefs.keepAliveInBackground,
                notificationsEnabled = prefs.notificationsEnabled,
                probe = null,
                probeError = null,
                probeBusy = false,
                probeUrl = "",
                connection = ConnectionState(status = ConnStatus.CONNECTING),
            )
        }
    }

    fun probeServer(input: String) {
        val lang = _state.value.language
        val seq = ++probeSeq
        val normalized: String = try {
            Endpoints.normalizeServerUrl(input)
        } catch (e: Throwable) {
            _state.update { it.copy(probe = null, probeError = errorText(e), probeBusy = false, probeUrl = input) }
            return
        }
        _state.update { it.copy(probeBusy = true, probeError = null, probeUrl = normalized) }
        scope.launch {
            try {
                val info = io { ApiClient(normalized, null).health() }
                if (seq != probeSeq) return@launch
                // Persist the user's checked endpoint only after a successful
                // probe. A different server invalidates any older local session.
                val previousSaved = Endpoints.normalizeStoredEndpoint(prefs.serverUrl)
                if (previousSaved != null && previousSaved != normalized) prefs.clearSession()
                prefs.serverUrl = normalized
                _state.update {
                    it.copy(
                        probeBusy = false,
                        probe = info,
                        probeError = null,
                        probeUrl = normalized,
                        serverUrl = normalized,
                    )
                }
            } catch (e: Throwable) {
                if (seq != probeSeq) return@launch
                _state.update {
                    it.copy(
                        probeBusy = false,
                        probe = null,
                        probeError = Strings.t(lang, "connect.no_server", "reason" to (e.message ?: "network")),
                        probeUrl = normalized,
                    )
                }
            }
        }
    }

    fun login(serverInput: String, username: String, password: String) {
        if (_state.value.loginBusy) return
        probeSeq += 1
        _state.update { it.copy(loginBusy = true, loginError = null) }
        scope.launch {
            try {
                val baseUrl = Endpoints.normalizeServerUrl(serverInput)
                val uname = username.trim()
                if (uname.isEmpty() || password.isEmpty()) {
                    _state.update { it.copy(loginBusy = false, loginError = s("err_invalid_credentials")) }
                    return@launch
                }
                val client = ApiClient(baseUrl, null)
                val res = io { client.login(uname, password) }
                if (res.token.isEmpty()) throw ApiException(500, s("err_generic"))
                prefs.serverUrl = baseUrl
                prefs.token = res.token
                prefs.sessionUserJson = briefJson(res.user.brief)
                prefs.sessionServerName = res.server.name
                prefs.lastUsername = uname
                _state.update { it.copy(loginBusy = false, loginError = null, lastUsername = uname, serverUrl = baseUrl) }
                startSession(baseUrl, res.token, res.user.brief, res.server.name, res.user)
            } catch (e: Throwable) {
                _state.update { it.copy(loginBusy = false, loginError = errorText(e)) }
            }
        }
    }

    fun register(serverInput: String, invite: String, username: String, displayName: String, password: String) {
        if (_state.value.loginBusy) return
        probeSeq += 1
        _state.update { it.copy(loginBusy = true, loginError = null) }
        scope.launch {
            try {
                val baseUrl = Endpoints.normalizeServerUrl(serverInput)
                val uname = username.trim()
                val dn = displayName.trim().ifEmpty { uname }
                val parsedInvite = Invites.parse(invite, baseUrl)
                if (parsedInvite is Invites.ParseResult.Error) {
                    val key = if (parsedInvite.reason == "wrong_server") "err_invite_wrong_server" else "err_invite_invalid"
                    _state.update { it.copy(loginBusy = false, loginError = s(key)) }
                    return@launch
                }
                val inviteCode = (parsedInvite as Invites.ParseResult.Ok).code
                val client = ApiClient(baseUrl, null)
                val res = io { client.register(inviteCode, uname, dn, password) }
                if (res.token.isEmpty()) throw ApiException(500, s("err_generic"))
                prefs.serverUrl = baseUrl
                prefs.token = res.token
                prefs.sessionUserJson = briefJson(res.user.brief)
                prefs.sessionServerName = res.server.name
                prefs.lastUsername = uname
                _state.update { it.copy(loginBusy = false, loginError = null, lastUsername = uname, serverUrl = baseUrl) }
                startSession(baseUrl, res.token, res.user.brief, res.server.name, res.user)
            } catch (e: Throwable) {
                _state.update { it.copy(loginBusy = false, loginError = errorText(e)) }
            }
        }
    }

    fun reconnectNow() {
        if (_state.value.phase == Phase.MAIN) {
            ws.reconnectNow()
            if (_state.value.connection.status == ConnStatus.ONLINE) voice.onWsOnline()
        }
    }

    fun setForeground(fg: Boolean) {
        _state.update { it.copy(foreground = fg) }
        if (fg && _state.value.phase == Phase.MAIN) {
            // Returning to the foreground is a network-resume event: probe live
            // media/ICE, refresh ATI, and revive a dropped control socket when
            // connectivity is available. Keeps pre-existing behavior when offline.
            if (lastNetworkOnline != false) {
                try {
                    if (!ws.isOpen) ws.reconnectNow()
                } catch (_: Throwable) {
                }
                try {
                    voice.onNetworkResume()
                } catch (_: Throwable) {
                }
                probeHttps()
                scheduleAtiPublish()
            }
        }
    }

    // ------------------------------------------------------------------ preferences

    fun setLanguage(lang: String) {
        val l = if (lang == "en") "en" else "fa"
        prefs.language = l
        _state.update { it.copy(language = l) }
    }

    fun setNotificationsEnabled(enabled: Boolean) {
        prefs.notificationsEnabled = enabled
        _state.update { it.copy(notificationsEnabled = enabled) }
    }

    fun setKeepAlive(enabled: Boolean) {
        prefs.keepAliveInBackground = enabled
        _state.update { it.copy(keepAlive = enabled) }
        if (_state.value.phase == Phase.MAIN) {
            try {
                if (enabled) SiowConnectionService.start(appContext) else SiowConnectionService.stop(appContext)
            } catch (_: Throwable) {
            }
        }
    }

    fun setVoiceQuality(q: String) {
        val v = when (q) { "low", "high" -> q; else -> "balanced" }
        prefs.voiceQuality = v
        _state.update { it.copy(voiceQuality = v) }
    }

    // ------------------------------------------------------------------ permissions helpers

    private fun perm(ch: Channel, pick: (ChannelPerms) -> Boolean): Boolean {
        val p = ch.permissions ?: return false
        return pick(p)
    }

    fun canSend(ch: Channel): Boolean = perm(ch) { it.sendMessages }
    fun canJoinVoice(ch: Channel): Boolean = perm(ch) { it.joinVoice }
    fun canUseMusic(ch: Channel): Boolean = perm(ch) { it.useMusic }
    fun canPin(ch: Channel): Boolean = perm(ch) { it.pinMessages }
    fun canManageChannel(ch: Channel): Boolean = perm(ch) { it.manageChannel }
    fun canManageMessages(ch: Channel): Boolean = perm(ch) { it.manageMessages }
    fun canEditOwn(ch: Channel): Boolean = perm(ch) { it.editOwnMessages }
    fun canDeleteOwn(ch: Channel): Boolean = perm(ch) { it.deleteOwnMessages }
    fun canDeleteOthers(ch: Channel): Boolean = perm(ch) { it.deleteOthersMessages }
    fun canAddReactions(ch: Channel): Boolean = perm(ch) { it.addReactions }
    fun canManageChannels(): Boolean = _state.value.globalPerms.contains("manage_channels")

    fun mentionCandidates(channelId: String): List<User> {
        val st = _state.value
        val ids = st.mentionable[channelId] ?: return emptyList()
        val byId = st.users.associateBy { it.id }
        return ids.mapNotNull { byId[it] }
    }

    // ------------------------------------------------------------------ channel selection & viewing

    fun selectChannel(channelId: String) {
        val ch = _state.value.channels.firstOrNull { it.id == channelId } ?: return
        _state.update { it.copy(activeChannelId = channelId) }
        if (ch.isText) {
            loadMessages(channelId)
            markChannelRead(channelId)
        }
    }

    fun setViewingChannel(channelId: String) {
        val ch = _state.value.channels.firstOrNull { it.id == channelId } ?: return
        if (!ch.isText) return
        _state.update { s ->
            s.copy(
                activeChannelId = channelId,
                viewingChannelId = channelId,
            )
        }
        loadMessages(channelId)
        markChannelRead(channelId)
    }

    fun clearViewingChannel(channelId: String) {
        _state.update { s -> if (s.viewingChannelId == channelId) s.copy(viewingChannelId = null) else s }
        stopTyping(channelId)
    }

    fun setViewingDm(conversationId: String) {
        val st = _state.value
        if (st.dms.none { it.id == conversationId }) return
        _state.update { s ->
            s.copy(
                activeDmId = conversationId,
                viewingDmId = conversationId,
                dms = s.dms.map { if (it.id == conversationId) it.copy(unread = 0) else it },
            )
        }
        loadDmMessages(conversationId)
        markDmRead(conversationId)
    }

    fun clearViewingDm(conversationId: String) {
        _state.update { s -> if (s.viewingDmId == conversationId) s.copy(viewingDmId = null) else s }
        stopDmTyping(conversationId)
    }

    fun clearHighlight() {
        _state.update { if (it.highlightMessageId != null) it.copy(highlightMessageId = null) else it }
    }

    // ------------------------------------------------------------------ websocket event reduction

    private fun handleEvent(evt: JSONObject) {
        when (evt.optStr("type")) {
            "hello" -> onHello(evt)
            "pong" -> {}
            "presence" -> onPresence(evt)
            "server.updated" -> {
                evt.objOrNull("server")?.let { srv ->
                    _state.update { it.copy(server = parseServerInfo(srv)) }
                }
            }
            "profile.updated" -> {
                val userId = evt.strOrNull("user_id")
                _state.update { it.copy(profileRevision = it.profileRevision + 1) }
                val meId = _state.value.me?.id
                if (userId == null || userId == meId) loadMyProfile()
            }
            "badges.update" -> {
                evt.arrOrNull("badges")?.let { arr ->
                    _state.update { it.copy(badges = parseBadges(arr), profileRevision = it.profileRevision + 1) }
                    loadMyProfile()
                }
            }
            "roles.update" -> onRolesUpdate(evt)
            "channels.update" -> {
                val channels = evt.arrOrNull("channels")?.objs()?.map { parseChannel(it) } ?: emptyList()
                reconcileChannels(channels)
            }
            "channel.deleted" -> onChannelDeleted(evt.optStr("channel_id"))
            "friends.update" -> {
                evt.objOrNull("friends")?.let { raw ->
                    _state.update { it.copy(friends = applyLivePresenceTo(parseFriendsSnapshot(raw), it.users)) }
                }
            }
            "dms.update" -> {
                evt.arrOrNull("dms")?.let { arr ->
                    val dms = sortDms(arr.objs().mapNotNull { parseDmConversation(it) })
                    _state.update { s ->
                        val viewing = s.viewingDmId?.takeIf { id -> dms.any { it.id == id } }
                        val active = s.activeDmId?.takeIf { id -> dms.any { it.id == id } } ?: viewing
                        s.copy(dms = dms.map { if (it.id == viewing && it.unread > 0) it.copy(unread = 0) else it }, viewingDmId = viewing, activeDmId = active)
                    }
                }
            }
            "dm.message" -> {
                val msg = evt.objOrNull("message")?.let { parseDmMessage(it) }
                if (msg != null) onDmMessage(msg, evt.objOrNull("conversation")?.let { parseDmConversation(it) })
            }
            "dm.conversation" -> evt.objOrNull("conversation")?.let { parseDmConversation(it) }?.let { updateDmConversation(it, false) }
            "dm.typing" -> onDmTyping(evt)
            "dm.error" -> markDmError(evt.optStr("client_id"), evt.optStr("error", "error"))
            "message.new" -> evt.objOrNull("message")?.let { parseMessage(it) }?.let { onMessageNew(it) }
            "message.edit" -> evt.objOrNull("message")?.let { parseMessage(it) }?.let { replaceMessage(it) }
            "message.delete" -> onMessageDelete(evt.optStr("channel_id"), evt.optLong("message_id"), evt.strOrNull("deleted_by"))
            "message.reactions" -> {
                val arr = evt.arrOrNull("reactions") ?: JSONArray()
                patchMessageById(evt.optStr("channel_id"), evt.optLong("message_id")) { it.copy(reactions = parseReactions(arr)) }
            }
            "emoji.library.updated" -> {
                evt.arrOrNull("emojis")?.let { arr ->
                    _state.update { it.copy(emojis = arr.objs().map { parseEmoji(it) }) }
                }
            }
            "message.pin" -> evt.objOrNull("message")?.let { parseMessage(it) }?.let { onMessagePin(it) }
            "unread.update", "read.state" -> evt.objOrNull("unread")?.let { mergeUnreadUpdate(parseUnread(it)) }
            "typing.update" -> onTypingUpdate(evt)
            "voice.room" -> onVoiceRoom(evt)
            "voice.activity" -> {}
            "voice.signal" -> {
                val from = evt.optStr("from")
                val payload = evt.objOrNull("payload")
                if (from.isNotEmpty() && payload != null) voice.onSignal(from, payload)
            }
            "music.state", "music.track.started", "music.track.changed", "music.track.ended",
            "music.queue.updated", "music.paused", "music.resumed", "music.stopped",
            "music.volume.updated", "music.bot.joined", "music.bot.left", "music.error" -> onMusicEvent(evt)
            "music.search.results" -> onMusicSearchResults(evt)
            "music.search.error" -> onMusicSearchError(evt)
            "error" -> onErrorEvent(evt)
            "message.error" -> markMessageError(evt.optStr("client_id"), evt.optStr("error", "error"))
            "auth.revoked" -> failSession(Strings.t(_state.value.language, "err_session_revoked"))
            "server.stopping" -> onServerStopping()
            else -> {}
        }
    }

    private fun onHello(evt: JSONObject) {
        ws.notifyHealthy()
        syncAtiCapabilities()
        val rawUser = evt.objOrNull("user")
        val user = rawUser?.let { parseUser(it) }
        val users = evt.arrOrNull("users")?.objs()?.map { parseUser(it) } ?: emptyList()
        val channels = evt.arrOrNull("channels")?.objs()?.map { parseChannel(it) } ?: emptyList()
        val roles = evt.arrOrNull("roles")?.objs()?.map { parseRole(it) } ?: emptyList()
        val unreadList = evt.arrOrNull("unread")?.objs()?.map { parseUnread(it) } ?: emptyList()
        val mentionable = HashMap<String, List<String>>()
        evt.objOrNull("mentionable")?.let { m ->
            for (k in m.keys()) {
                m.optJSONArray(k)?.let { mentionable[k] = it.strings() }
            }
        }
        val perms = evt.objOrNull("permissions")
        val server = parseServerInfo(evt.objOrNull("server"))
        val profile = evt.objOrNull("profile")?.let { parseOwnProfile(it) }
        val limits = parseProfileLimits(evt.objOrNull("profile_limits"))
        val badges = parseBadges(evt.arrOrNull("badges"))
        val friends = parseFriendsSnapshot(evt.objOrNull("friends"))
        val dms = evt.arrOrNull("dms")?.objs()?.mapNotNull { parseDmConversation(it) } ?: emptyList()
        val emojis = evt.arrOrNull("emojis")?.objs()?.map { parseEmoji(it) } ?: emptyList()
        val gif = evt.objOrNull("gif")
        val music = HashMap<String, MusicState>()
        evt.objOrNull("music")?.objOrNull("channels")?.let { mc ->
            for (k in mc.keys()) {
                mc.optJSONObject(k)?.let { snap ->
                    val ms = parseMusicState(snap)
                    music[k] = if (ms.channelId.isEmpty()) ms.copy(channelId = k) else ms
                }
            }
        }
        val voiceSnap = parseVoiceSnapshot(evt.objOrNull("voice"))
        val selfUser = mergeSelfProfile(user, profile)
        val prev = _state.value
        val active = prev.activeChannelId?.takeIf { id -> channels.any { it.id == id && it.isText } }
            ?: channels.firstOrNull { it.isText }?.id
        val activeDm = prev.activeDmId?.takeIf { id -> dms.any { it.id == id } }
        val viewing = prev.viewingChannelId?.takeIf { id -> channels.any { it.id == id && it.isText } }
        val viewingDm = prev.viewingDmId?.takeIf { id -> dms.any { it.id == id } }
        val unreadInfo = HashMap<String, UnreadInfo>()
        val unread = HashMap<String, Long>()
        for (u in unreadList) {
            if (u.channelId == viewing) {
                unreadInfo[u.channelId] = u.copy(unread = 0, mentions = 0)
                unread[u.channelId] = 0
            } else {
                unreadInfo[u.channelId] = u
                unread[u.channelId] = u.unread
            }
        }
        val liveFriends = applyLivePresenceTo(friends, users)
        val userById = users.associateBy { it.id }
        val liveDms = dms.map { liveDm(it, userById) }.map { if (it.id == viewingDm) it.copy(unread = 0) else it }
        val sess = prev.session?.let { it.copy(user = selfUser?.brief ?: it.user, serverName = server.name) }
        _state.update { st ->
            st.copy(
                phase = Phase.MAIN,
                connection = ConnectionState(status = ConnStatus.ONLINE, attempt = 0, everConnected = true, latencyMs = st.connection.latencyMs),
                session = sess,
                me = selfUser ?: st.me,
                server = server,
                users = users,
                channels = channels,
                roles = roles,
                unread = unread,
                unreadInfo = unreadInfo,
                mentionable = mentionable,
                globalPerms = perms?.arrOrNull("global")?.strings() ?: emptyList(),
                channelDefaults = perms?.arrOrNull("channel_defaults")?.strings() ?: emptyList(),
                myProfile = profile ?: st.myProfile,
                profileLimits = limits,
                badges = badges,
                profileRevision = st.profileRevision + 1,
                friends = liveFriends,
                dms = sortDms(liveDms),
                activeChannelId = active,
                viewingChannelId = viewing,
                activeDmId = activeDm,
                viewingDmId = viewingDm,
                emojis = emojis,
                gifConfigured = gif?.optBool("configured") ?: false,
                gifProvider = gif?.strOrNull("provider"),
                music = music,
                musicErrors = emptyMap(),
                typing = emptyMap(),
                dmTyping = emptyMap(),
                voiceRoom = voiceSnap,
                pins = emptyMap(),
                loginError = null,
                loginBusy = false,
            )
        }
        // Persist refreshed session info.
        if (sess != null) {
            prefs.sessionUserJson = briefJson(sess.user)
            prefs.sessionServerName = sess.serverName
        }
        clearTypingState()
        _messages.update { m -> m.mapValues { (_, v) -> v.copy(loaded = false, loading = false, loadingOlder = false, error = null) } }
        _dmMessages.update { m -> m.mapValues { (_, v) -> v.copy(loaded = false, loading = false, loadingOlder = false, error = null) } }

        refreshIceServers()
        voice.onRoomSnapshot(voiceSnap)
        voice.onWsOnline()

        resendPending()
        resendPendingDms()

        val st = _state.value
        val ac = st.activeChannelId
        if (ac != null) loadMessages(ac)
        if (viewing != null) markChannelRead(viewing)
        val ad = st.activeDmId
        if (ad != null) {
            loadDmMessages(ad)
            if (st.viewingDmId == ad) markDmRead(ad)
        }
    }

    private fun mergeSelfProfile(me: User?, profile: OwnProfile?): User? {
        if (me == null || profile == null || me.id != profile.id) return me
        return me.copy(
            displayName = profile.displayName,
            avatarColor = profile.avatarColor,
            avatarUrl = profile.avatarUrl,
            accentColor = profile.accentColor,
            presence = profile.presence,
            online = true,
            isOwner = profile.isOwner,
            role = profile.role,
            roleName = profile.roleName,
            roleColor = profile.roleColor,
            rank = profile.rank,
        )
    }

    private fun applyOwnProfile(profile: OwnProfile, limits: ProfileLimits) {
        _state.update { st ->
            val me = st.me
            val nextMe = if (me != null && me.id == profile.id) {
                me.copy(
                    displayName = profile.displayName,
                    avatarColor = profile.avatarColor,
                    avatarUrl = profile.avatarUrl,
                    accentColor = profile.accentColor,
                    presence = profile.presence,
                    isOwner = profile.isOwner,
                    role = profile.role,
                    roleName = profile.roleName,
                    roleColor = profile.roleColor,
                    rank = profile.rank,
                )
            } else me
            val userJson = nextMe?.let { briefJson(it.brief) }
            if (userJson != null) prefs.sessionUserJson = userJson
            st.copy(myProfile = profile, profileLimits = limits, me = nextMe, profileRevision = st.profileRevision + 1)
        }
    }

    private fun loadMyProfile() {
        val a = api ?: return
        scope.launch {
            try {
                val (p, l) = io { a.profile() }
                if (api === a) applyOwnProfile(p, l)
            } catch (e: Throwable) {
                handleAuthError(e)
            }
        }
    }

    fun refreshProfile() {
        loadMyProfile()
    }

    private fun onPresence(evt: JSONObject) {
        val list = evt.arrOrNull("users")?.objs()?.map { parseUser(it) } ?: emptyList()
        val cur = _state.value
        val own = cur.me
        val fresh = own?.let { o -> list.firstOrNull { it.id == o.id } }
        val nextMe = if (fresh != null && own != null) {
            own.copy(
                displayName = fresh.displayName,
                avatarColor = fresh.avatarColor,
                avatarUrl = fresh.avatarUrl,
                accentColor = fresh.accentColor,
                isOwner = fresh.isOwner,
                role = fresh.role,
                roleName = fresh.roleName,
                roleColor = fresh.roleColor,
                rank = fresh.rank,
            )
        } else own
        val count = if (evt.has("user_count")) evt.optLong("user_count").toInt() else list.size
        val max = if (evt.has("max_users")) evt.optLong("max_users").toInt() else cur.server?.maxUsers
        val nextServer = cur.server?.let { it.copy(userCount = count, maxUsers = max ?: it.maxUsers) }
        val byId = list.associateBy { it.id }
        _state.update { st ->
            st.copy(
                users = list,
                me = nextMe,
                server = nextServer,
                profileRevision = st.profileRevision + 1,
                friends = applyLivePresenceTo(st.friends, list),
                dms = st.dms.map { liveDm(it, byId) },
            )
        }
        if (fresh != null && own != null && (fresh.role != own.role || fresh.isOwner != own.isOwner)) {
            refreshOwnAccess()
        }
    }

    private fun onRolesUpdate(evt: JSONObject) {
        val arr = evt.arrOrNull("roles") ?: return
        val next = arr.objs().map { parseRole(it) }
        val cur = _state.value
        val ownRoleId = cur.me?.role
        val before = cur.roles.firstOrNull { it.id == ownRoleId }
        val after = next.firstOrNull { it.id == ownRoleId }
        _state.update { it.copy(roles = next, profileRevision = it.profileRevision + 1) }
        if (ownRoleId != null && (before?.globalPermissions != after?.globalPermissions || before?.channelPermissions != after?.channelPermissions)) {
            refreshOwnAccess()
        }
    }

    private fun refreshOwnAccess() {
        if (accessRefreshRunning) {
            accessRefreshQueued = true
            return
        }
        val a = api ?: return
        accessRefreshRunning = true
        scope.launch {
            try {
                val pair = io { a.me() to a.channels() }
                if (api === a) {
                    _state.update { it.copy(me = pair.first) }
                    reconcileChannels(pair.second)
                }
            } catch (e: Throwable) {
                handleAuthError(e)
            } finally {
                accessRefreshRunning = false
                if (accessRefreshQueued) {
                    accessRefreshQueued = false
                    refreshOwnAccess()
                }
            }
        }
    }

    private fun reconcileChannels(channels: List<Channel>) {
        _state.update { s ->
            val active = s.activeChannelId?.takeIf { id -> channels.any { it.id == id && it.isText } }
                ?: channels.firstOrNull { it.isText }?.id
            val viewing = s.viewingChannelId?.takeIf { id -> channels.any { it.id == id && it.isText } }
            s.copy(channels = channels, activeChannelId = active, viewingChannelId = viewing)
        }
        val st = _state.value
        val active = st.activeChannelId
        if (active != null && st.viewingChannelId == active) {
            val cm = _messages.value[active]
            if (cm == null || !cm.loaded) loadMessages(active)
        }
        // Drop cached message lists for channels we can no longer see.
        val allowed = channels.filter { it.isText }.map { it.id }.toHashSet()
        _messages.update { m -> m.filterKeys { allowed.contains(it) } }
    }

    private fun onChannelDeleted(channelId: String) {
        if (channelId.isEmpty()) return
        _state.update { s ->
            val channels = s.channels.filter { it.id != channelId }
            val active = if (s.activeChannelId == channelId) {
                channels.firstOrNull { it.isText }?.id
            } else s.activeChannelId?.takeIf { id -> channels.any { it.id == id } } ?: channels.firstOrNull { it.isText }?.id
            val viewing = if (s.viewingChannelId == channelId) null else s.viewingChannelId
            s.copy(
                channels = channels,
                activeChannelId = active,
                viewingChannelId = viewing,
                music = s.music - channelId,
                musicErrors = s.musicErrors - channelId,
                musicSearch = s.musicSearch - channelId,
                pins = s.pins - channelId,
                unread = s.unread - channelId,
                unreadInfo = s.unreadInfo - channelId,
            )
        }
        _messages.update { it - channelId }
        val st = _state.value
        if (st.viewingChannelId != null) {
            val id = st.viewingChannelId
            loadMessages(id)
            markChannelRead(id)
        }
    }

    private fun onServerStopping() {
        TransportRuntime.recordWsObservation(
            ok = false,
            failure = FailureKind.SERVER_STOPPING,
            detail = "server stopping",
        )
        scheduleAtiPublish()
        voice.onWsDown()
        clearTypingState()
        _state.update {
            it.copy(
                connection = it.connection.copy(status = ConnStatus.STOPPED, reason = "server_stopping"),
                typing = emptyMap(),
                dmTyping = emptyMap(),
            )
        }
        toast(ToastKind.INFO, s("connect.waiting_server"))
    }

    // ------------------------------------------------------------------ presence in social graph

    private fun liveSocial(u: SocialUser, byId: Map<String, User>): SocialUser {
        val live = byId[u.id] ?: return u
        return u.copy(
            displayName = live.displayName.ifEmpty { u.displayName },
            avatarColor = live.avatarColor,
            avatarUrl = live.avatarUrl ?: u.avatarUrl,
            accentColor = live.accentColor ?: u.accentColor,
            online = live.online,
            presence = live.presence.ifEmpty { if (live.online) "online" else "offline" },
        )
    }

    private fun applyLivePresenceTo(snap: FriendsSnapshot, users: List<User>): FriendsSnapshot {
        if (users.isEmpty()) return snap
        val byId = users.associateBy { it.id }
        return snap.copy(
            friends = snap.friends.map { it.copy(user = liveSocial(it.user, byId)) },
            incoming = snap.incoming.map { it.copy(user = liveSocial(it.user, byId)) },
            outgoing = snap.outgoing.map { it.copy(user = liveSocial(it.user, byId)) },
            blocked = snap.blocked.map { it.copy(user = liveSocial(it.user, byId)) },
        )
    }

    private fun liveDm(c: DmConversation, byId: Map<String, User>): DmConversation = c.copy(peer = liveSocial(c.peer, byId))

    private fun sortDms(list: List<DmConversation>): List<DmConversation> =
        list.sortedByDescending { it.lastMessageAt ?: it.createdAt }

    private fun updateDmConversation(incoming: DmConversation, authoritative: Boolean) {
        _state.update { st ->
            val cur = st.dms
            val idx = cur.indexOfFirst { it.id == incoming.id }
            val list = cur.toMutableList()
            if (idx < 0) {
                list.add(incoming)
            } else {
                val local = cur[idx]
                val localLast = local.lastMessage?.id ?: 0L
                val incomingLast = incoming.lastMessage?.id ?: 0L
                val merged = if (!authoritative && localLast > incomingLast) {
                    incoming.copy(
                        lastMessage = local.lastMessage,
                        lastMessageAt = local.lastMessageAt ?: incoming.lastMessageAt,
                        unread = local.unread,
                    )
                } else incoming
                list[idx] = if (merged.id == st.viewingDmId) merged.copy(unread = 0) else merged
            }
            st.copy(dms = sortDms(list))
        }
    }

    // ------------------------------------------------------------------ unread & read state

    private fun mergeUnreadUpdate(u: UnreadInfo) {
        if (u.channelId.isEmpty()) return
        val viewing = _state.value.viewingChannelId == u.channelId
        _state.update { st ->
            st.copy(
                unreadInfo = st.unreadInfo + (u.channelId to if (viewing) u.copy(unread = 0, mentions = 0) else u),
                unread = st.unread + (u.channelId to if (viewing) 0L else u.unread),
            )
        }
        if (viewing && (u.unread > 0 || u.mentions > 0)) markChannelRead(u.channelId)
    }

    fun markChannelRead(channelId: String, messageId: Long? = null) {
        val a = api ?: return
        val key = "$channelId:${messageId ?: "latest"}"
        if (!readInFlight.add(key)) return
        scope.launch {
            try {
                val u = io { a.markRead(channelId, messageId) }
                readInFlight.remove(key)
                if (api === a) mergeUnreadUpdate(u)
            } catch (e: Throwable) {
                readInFlight.remove(key)
                handleAuthError(e)
            }
        }
    }

    // ------------------------------------------------------------------ channel messages

    fun loadMessages(channelId: String, force: Boolean = false) {
        val cur = _messages.value[channelId] ?: ChannelMessages()
        if (cur.loading) return
        if (cur.loaded && !force) return
        val a = api ?: return
        _messages.update { m ->
            val p = m[channelId] ?: ChannelMessages()
            m + (channelId to p.copy(loading = true, error = null))
        }
        scope.launch {
            try {
                val fetched = io { a.messages(channelId, limit = PAGE_SIZE) }
                if (api !== a) return@launch
                _messages.update { m ->
                    val prev = m[channelId] ?: ChannelMessages()
                    val merged = mergeFetched(prev.list, fetched)
                    val hasMore = if (prev.loaded) prev.hasMore else fetched.size >= PAGE_SIZE
                    m + (channelId to prev.copy(list = merged, loaded = true, loading = false, error = null, hasMore = hasMore))
                }
                if (_state.value.viewingChannelId == channelId) markChannelRead(channelId)
            } catch (e: Throwable) {
                if (api !== a) return@launch
                _messages.update { m ->
                    val p = m[channelId] ?: ChannelMessages()
                    m + (channelId to p.copy(loading = false, error = errorText(e)))
                }
                handleAuthError(e)
            }
        }
    }

    fun loadOlder(channelId: String) {
        val cm = _messages.value[channelId] ?: return
        if (cm.loadingOlder || !cm.hasMore) return
        val oldest = cm.list.firstOrNull { isServerId(it.id) }?.id ?: return
        val a = api ?: return
        _messages.update { m ->
            val p = m[channelId] ?: ChannelMessages()
            m + (channelId to p.copy(loadingOlder = true))
        }
        scope.launch {
            try {
                val fetched = io { a.messages(channelId, beforeId = oldest, limit = PAGE_SIZE) }
                if (api !== a) return@launch
                _messages.update { m ->
                    val prev = m[channelId] ?: ChannelMessages()
                    val ids = prev.list.filter { isServerId(it.id) }.map { it.id }.toHashSet()
                    val add = fetched.filter { it.id !in ids }
                    m + (channelId to prev.copy(
                        list = (add + prev.list).sortedBy { it.id },
                        loadingOlder = false,
                        hasMore = fetched.size >= PAGE_SIZE,
                    ))
                }
            } catch (e: Throwable) {
                if (api !== a) return@launch
                _messages.update { m ->
                    val p = m[channelId] ?: ChannelMessages()
                    m + (channelId to p.copy(loadingOlder = false))
                }
                if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            }
        }
    }

    fun loadAround(channelId: String, messageId: Long) {
        val a = api ?: return
        _messages.update { m ->
            val p = m[channelId] ?: ChannelMessages()
            m + (channelId to p.copy(loading = true, error = null))
        }
        scope.launch {
            try {
                val fetched = io { a.messages(channelId, aroundId = messageId, limit = PAGE_SIZE) }
                if (api !== a) return@launch
                _messages.update { m ->
                    val prev = m[channelId] ?: ChannelMessages()
                    val fetchedIds = fetched.map { it.id }.toHashSet()
                    val localPending = prev.list.filter { !isServerId(it.id) }
                    val kept = prev.list.filter { isServerId(it.id) && it.id !in fetchedIds }
                    m + (channelId to prev.copy(
                        list = (kept + fetched + localPending).sortedBy { it.id },
                        loaded = true,
                        loading = false,
                        hasMore = true,
                    ))
                }
            } catch (e: Throwable) {
                if (api !== a) return@launch
                _messages.update { m ->
                    val p = m[channelId] ?: ChannelMessages()
                    m + (channelId to p.copy(loading = false, error = errorText(e)))
                }
                handleAuthError(e)
            }
        }
    }

    /** Focuses a message in a channel (used by pins, search results and notifications). */
    fun jumpToMessage(channelId: String, messageId: Long) {
        val st = _state.value
        val ch = st.channels.firstOrNull { it.id == channelId }
        if (ch == null || !ch.isText) {
            toast(ToastKind.ERROR, s("chat.load_failed"))
            return
        }
        val cm = _messages.value[channelId]
        val present = cm?.list?.any { isServerId(it.id) && it.id == messageId } == true
        _state.update { it.copy(activeChannelId = channelId, highlightMessageId = messageId) }
        if (cm == null || !cm.loaded || !present) loadAround(channelId, messageId)
    }

    private fun mergeFetched(existing: List<Message>, fetched: List<Message>): List<Message> {
        val fetchedIds = fetched.map { it.id }.toHashSet()
        val fetchedClientIds = fetched.mapNotNull { it.clientId.takeIf { c -> c.isNotEmpty() } }.toHashSet()
        val minFetched = fetched.firstOrNull()?.id ?: Long.MAX_VALUE
        val older = existing.filter { isServerId(it.id) && it.id < minFetched && it.id !in fetchedIds }
        val localPending = existing.filter {
            !isServerId(it.id) && (it.sendState == SendState.PENDING || it.sendState == SendState.FAILED) &&
                (it.clientId.isEmpty() || it.clientId !in fetchedClientIds)
        }
        return (older + fetched + localPending).sortedBy { it.id }
    }

    private fun onMessageNew(msg: Message) {
        val s = _state.value
        val meId = s.me?.id
        val mine = meId != null && msg.user.id == meId
        upsertMessage(msg)
        if (mine) return
        val viewing = _state.value.viewingChannelId == msg.channelId
        if (viewing) {
            markChannelRead(msg.channelId)
        } else {
            _state.update { st -> st.copy(unread = st.unread + (msg.channelId to ((st.unread[msg.channelId] ?: 0L) + 1))) }
            notifyMessage(msg)
        }
    }

    private fun upsertMessage(msg: Message) {
        val cur = _messages.value[msg.channelId] ?: ChannelMessages()
        val list = cur.list
        clearSentPending(msg.clientId)
        if (list.any { isServerId(it.id) && it.id == msg.id }) return
        val pendingIdx = if (msg.clientId.isNotEmpty()) list.indexOfFirst { !isServerId(it.id) && it.clientId == msg.clientId } else -1
        val next = if (pendingIdx >= 0) {
            list.toMutableList().also { it[pendingIdx] = msg.copy(sendState = SendState.SENT) }.sortedBy { it.id }
        } else (list + msg.copy(sendState = SendState.SENT)).sortedBy { it.id }
        _messages.value = _messages.value + (msg.channelId to cur.copy(list = next))
    }

    private fun replaceMessage(msg: Message) {
        val cur = _messages.value[msg.channelId]
        if (cur == null) {
            upsertMessage(msg)
            return
        }
        val idx = cur.list.indexOfFirst { isServerId(it.id) && it.id == msg.id }
        if (idx < 0) {
            upsertMessage(msg)
            return
        }
        val next = cur.list.toMutableList()
        next[idx] = msg.copy(sendState = SendState.SENT)
        _messages.value = _messages.value + (msg.channelId to cur.copy(list = next))
    }

    private fun patchMessageById(channelId: String, id: Long, transform: (Message) -> Message) {
        if (!isServerId(id)) return
        if (channelId.isNotEmpty()) {
            val cur = _messages.value[channelId] ?: return
            var changed = false
            val next = cur.list.map {
                if (isServerId(it.id) && it.id == id) {
                    changed = true
                    transform(it)
                } else it
            }
            if (changed) _messages.value = _messages.value + (channelId to cur.copy(list = next))
            return
        }
        for ((cid, cm) in _messages.value) {
            if (cm.list.any { isServerId(it.id) && it.id == id }) {
                patchMessageById(cid, id, transform)
                break
            }
        }
    }

    private fun onMessageDelete(channelId: String, id: Long, deletedBy: String?) {
        if (channelId.isEmpty() || id <= 0) return
        patchMessageById(channelId, id) {
            it.copy(content = "", attachments = emptyList(), reactions = emptyList(), deletedAt = isoNow(), deletedBy = deletedBy)
        }
        _state.update { st ->
            val pins = st.pins[channelId]
            if (pins != null) st.copy(pins = st.pins + (channelId to pins.filter { it.id != id })) else st
        }
    }

    private fun onMessagePin(msg: Message) {
        replaceMessage(msg)
        _state.update { st ->
            val pins = st.pins[msg.channelId]
            if (pins == null) st
            else {
                val next = if (msg.pinnedAt != null) listOf(msg) + pins.filter { it.id != msg.id } else pins.filter { it.id != msg.id }
                st.copy(pins = st.pins + (msg.channelId to next))
            }
        }
    }

    private fun clearSentPending(clientId: String) {
        if (clientId.isEmpty()) return
        sentPending.remove(clientId)
        ackJobs.remove(clientId)?.cancel()
    }

    private fun markMessageError(clientId: String, error: String) {
        if (clientId.isEmpty()) return
        sentPending.remove(clientId)
        ackJobs.remove(clientId)?.cancel()
        for ((cid, cm) in _messages.value) {
            val idx = cm.list.indexOfFirst { !isServerId(it.id) && it.clientId == clientId }
            if (idx >= 0) {
                val next = cm.list.toMutableList()
                next[idx] = next[idx].copy(sendState = SendState.FAILED, localError = error)
                _messages.value = _messages.value + (cid to cm.copy(list = next))
                break
            }
        }
    }

    private fun sendPendingOverWs(msg: Message) {
        val clientId = msg.clientId
        if (clientId.isEmpty()) return
        if (shouldUseHttpMessaging()) {
            flushChannelOverHttp(msg.channelId)
            return
        }
        val ids = JSONArray()
        for (a in msg.attachments) ids.put(a.id)
        val payload = JSONObject()
            .put("type", "message.send")
            .put("channel_id", msg.channelId)
            .put("content", msg.content)
            .put("client_id", clientId)
            .put("attachment_ids", ids)
            .put("reply_to_id", msg.replyToId ?: JSONObject.NULL)
        if (!ws.send(payload)) {
            // Socket vanished between decision and send: if HTTPS is selected,
            // fall back immediately; otherwise keep pending until the next hello.
            if (shouldUseHttpMessaging()) {
                flushChannelOverHttp(msg.channelId)
            }
            return
        }
        sentPending.add(clientId)
        ackJobs.remove(clientId)?.cancel()
        ackJobs[clientId] = scope.launch {
            delay(MESSAGE_ACK_TIMEOUT_MS)
            ackJobs.remove(clientId)
            if (!sentPending.remove(clientId)) return@launch
            if (_state.value.connection.status != ConnStatus.ONLINE) return@launch
            if (shouldUseHttpMessaging()) {
                flushChannelOverHttp(msg.channelId)
            } else {
                markMessageError(clientId, "timeout")
            }
        }
    }

    private fun resendPending() {
        for (cm in _messages.value.values) {
            for (m in cm.list) {
                if (m.sendState == SendState.PENDING && !isServerId(m.id)) sendPendingOverWs(m)
            }
        }
    }

    private fun resendPendingDms() {
        for (dm in _dmMessages.value.values) {
            for (m in dm.list) {
                if (m.sendState == SendState.PENDING && !isServerId(m.id)) sendPendingDmOverWs(m)
            }
        }
    }

    fun sendMessage(channelId: String, content: String, attachments: List<Attachment> = emptyList(), replyToId: Long? = null) {
        val st = _state.value
        val me = st.me ?: return
        stopTyping(channelId)
        val text = normalizeEmojiTextForSend(content.trim(), st.emojis)
        if (text.isEmpty() && attachments.isEmpty()) return
        val clientId = UUID.randomUUID().toString()
        val target = if (replyToId != null) _messages.value[channelId]?.list?.firstOrNull { isServerId(it.id) && it.id == replyToId } else null
        val replyPreview = target?.let {
            ReplyPreview(
                id = it.id,
                channelId = it.channelId,
                user = it.user,
                content = if (it.isDeleted) "" else it.content,
                deleted = it.isDeleted,
                attachments = if (it.isDeleted) emptyList() else it.attachments,
            )
        }
        val msg = Message(
            id = TEMP_ID_BASE + tempId.incrementAndGet(),
            channelId = channelId,
            user = me.brief,
            content = text,
            clientId = clientId,
            createdAt = isoNow(),
            attachments = attachments,
            replyToId = replyToId,
            replyPreview = replyPreview,
            sendState = SendState.PENDING,
        )
        _messages.update { m ->
            val prev = m[channelId] ?: ChannelMessages()
            m + (channelId to prev.copy(list = (prev.list + msg).sortedBy { it.id }))
        }
        sendPendingOverWs(msg)
    }

    fun retryMessage(clientId: String) {
        for ((cid, cm) in _messages.value) {
            val idx = cm.list.indexOfFirst { !isServerId(it.id) && it.clientId == clientId }
            if (idx >= 0) {
                val next = cm.list.toMutableList()
                val msg = next[idx].copy(sendState = SendState.PENDING, localError = null)
                next[idx] = msg
                _messages.value = _messages.value + (cid to cm.copy(list = next))
                sendPendingOverWs(msg)
                return
            }
        }
    }

    suspend fun editMessage(id: Long, content: String): Boolean {
        val a = api ?: return false
        val text = normalizeEmojiTextForSend(content.trim(), _state.value.emojis)
        return try {
            val msg = io { a.editMessage(id, text) }
            replaceMessage(msg)
            true
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            false
        }
    }

    suspend fun deleteMessage(id: Long): Boolean {
        val a = api ?: return false
        return try {
            io { a.deleteMessage(id) }
            val meId = _state.value.me?.id
            for ((cid, cm) in _messages.value) {
                if (cm.list.any { isServerId(it.id) && it.id == id }) {
                    patchMessageById(cid, id) {
                        it.copy(content = "", attachments = emptyList(), reactions = emptyList(), deletedAt = isoNow(), deletedBy = meId)
                    }
                    _state.update { st ->
                        val pins = st.pins[cid]
                        if (pins != null) st.copy(pins = st.pins + (cid to pins.filter { p -> p.id != id })) else st
                    }
                    break
                }
            }
            true
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            false
        }
    }

    suspend fun toggleReaction(id: Long, emoji: String) {
        val a = api ?: return
        try {
            val reactions = io { a.toggleReaction(id, emoji) }
            for ((cid, cm) in _messages.value) {
                if (cm.list.any { isServerId(it.id) && it.id == id }) {
                    patchMessageById(cid, id) { it.copy(reactions = reactions) }
                    break
                }
            }
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
        }
    }

    suspend fun removeReaction(id: Long, emoji: String) {
        val a = api ?: return
        try {
            val reactions = io { a.removeReaction(id, emoji) }
            for ((cid, cm) in _messages.value) {
                if (cm.list.any { isServerId(it.id) && it.id == id }) {
                    patchMessageById(cid, id) { it.copy(reactions = reactions) }
                    break
                }
            }
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
        }
    }

    suspend fun setPinned(id: Long, pinned: Boolean): Boolean {
        val a = api ?: return false
        return try {
            val msg = io { a.setPin(id, pinned) }
            replaceMessage(msg)
            onMessagePin(msg)
            true
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            false
        }
    }

    suspend fun loadPins(channelId: String): List<Message> {
        val a = api ?: throw NetworkException("not connected")
        return try {
            val list = io { a.pinnedMessages(channelId) }
            _state.update { it.copy(pins = it.pins + (channelId to list)) }
            list
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    suspend fun searchMessages(q: String, channelId: String? = null): List<SearchHit> {
        val a = api ?: throw NetworkException("not connected")
        return try {
            io { a.search(q, channelId = channelId, limit = 40) }
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    // ------------------------------------------------------------------ typing leases

    fun sendTyping(channelId: String) {
        if (_state.value.connection.status != ConnStatus.ONLINE) return
        val now = SystemClock.elapsedRealtime()
        val last = ownTypingSent[channelId] ?: 0L
        if (last == 0L || now - last >= TYPING_REFRESH_MS) {
            if (ws.send(JSONObject().put("type", "typing.start").put("channel_id", channelId))) {
                ownTypingSent[channelId] = now
            }
        }
        ownTypingStop.remove(channelId)?.cancel()
        ownTypingStop[channelId] = scope.launch {
            delay(TYPING_STOP_DELAY_MS)
            stopTyping(channelId)
        }
    }

    fun stopTyping(channelId: String) {
        ownTypingStop.remove(channelId)?.cancel()
        if (ownTypingSent.remove(channelId) != null) {
            ws.send(JSONObject().put("type", "typing.stop").put("channel_id", channelId))
        }
    }

    private fun onTypingUpdate(evt: JSONObject) {
        val channelId = evt.optStr("channel_id")
        if (channelId.isEmpty()) return
        val st = _state.value
        if (st.channels.none { it.id == channelId && it.isText }) return
        val meId = st.me?.id
        val users = (evt.arrOrNull("users")?.objs() ?: emptyList()).mapNotNull { parseBrief(it) }.filter { it.id != meId }
        typingExpiry.remove(channelId)?.cancel()
        _state.update { s ->
            if (users.isEmpty()) s.copy(typing = s.typing - channelId)
            else s.copy(typing = s.typing + (channelId to users))
        }
        if (users.isNotEmpty()) {
            typingExpiry[channelId] = scope.launch {
                delay(TYPING_EXPIRY_MS)
                typingExpiry.remove(channelId)
                _state.update { s -> s.copy(typing = s.typing - channelId) }
            }
        }
    }

    fun sendDmTyping(conversationId: String) {
        val st = _state.value
        if (st.connection.status != ConnStatus.ONLINE) return
        val conv = st.dms.firstOrNull { it.id == conversationId } ?: return
        if (!conv.canSend) return
        val now = SystemClock.elapsedRealtime()
        val last = ownDmTypingSent[conversationId] ?: 0L
        if (last == 0L || now - last >= TYPING_REFRESH_MS) {
            if (ws.send(JSONObject().put("type", "dm.typing.start").put("conversation_id", conversationId))) {
                ownDmTypingSent[conversationId] = now
            }
        }
        ownDmTypingStop.remove(conversationId)?.cancel()
        ownDmTypingStop[conversationId] = scope.launch {
            delay(TYPING_STOP_DELAY_MS)
            stopDmTyping(conversationId)
        }
    }

    fun stopDmTyping(conversationId: String) {
        ownDmTypingStop.remove(conversationId)?.cancel()
        if (ownDmTypingSent.remove(conversationId) != null) {
            ws.send(JSONObject().put("type", "dm.typing.stop").put("conversation_id", conversationId))
        }
    }

    private fun onDmTyping(evt: JSONObject) {
        val cid = evt.optStr("conversation_id")
        if (cid.isEmpty()) return
        val user = evt.objOrNull("user")?.let { parseBrief(it) }
        val meId = _state.value.me?.id
        if (user == null || user.id == meId) return
        val active = evt.optBool("active")
        dmTypingExpiry.remove(cid)?.cancel()
        _state.update { s ->
            if (active) s.copy(dmTyping = s.dmTyping + (cid to user))
            else s.copy(dmTyping = s.dmTyping - cid)
        }
        if (active) {
            dmTypingExpiry[cid] = scope.launch {
                delay(TYPING_EXPIRY_MS)
                dmTypingExpiry.remove(cid)
                _state.update { s -> s.copy(dmTyping = s.dmTyping - cid) }
            }
        }
    }

    // ------------------------------------------------------------------ direct messages

    private fun mergeDmFetched(existing: List<DmMessage>, fetched: List<DmMessage>): List<DmMessage> {
        val fetchedIds = fetched.map { it.id }.toHashSet()
        val fetchedClientIds = fetched.mapNotNull { it.clientId.takeIf { c -> c.isNotEmpty() } }.toHashSet()
        val minFetched = fetched.firstOrNull()?.id ?: Long.MAX_VALUE
        val maxFetched = fetched.lastOrNull()?.id ?: Long.MIN_VALUE
        val older = existing.filter { isServerId(it.id) && it.id < minFetched && it.id !in fetchedIds }
        val newer = existing.filter { isServerId(it.id) && it.id > maxFetched && it.id !in fetchedIds }
        val localPending = existing.filter { !isServerId(it.id) && (it.clientId.isEmpty() || it.clientId !in fetchedClientIds) }
        return (older + fetched + newer + localPending).sortedBy { it.id }
    }

    fun loadDmMessages(conversationId: String) {
        val cur = _dmMessages.value[conversationId] ?: DmMessages()
        if (cur.loading) return
        if (cur.loaded) return
        val a = api ?: return
        _dmMessages.update { m ->
            val p = m[conversationId] ?: DmMessages()
            m + (conversationId to p.copy(loading = true, error = null))
        }
        scope.launch {
            try {
                val fetched = io { a.dmMessages(conversationId, limit = PAGE_SIZE) }
                if (api !== a) return@launch
                _dmMessages.update { m ->
                    val prev = m[conversationId] ?: DmMessages()
                    val merged = mergeDmFetched(prev.list, fetched)
                    val hasMore = if (prev.loaded) prev.hasMore else fetched.size >= PAGE_SIZE
                    m + (conversationId to prev.copy(list = merged, loaded = true, loading = false, error = null, hasMore = hasMore))
                }
                if (_state.value.viewingDmId == conversationId) markDmRead(conversationId)
            } catch (e: Throwable) {
                if (api !== a) return@launch
                _dmMessages.update { m ->
                    val p = m[conversationId] ?: DmMessages()
                    m + (conversationId to p.copy(loading = false, error = errorText(e)))
                }
                handleAuthError(e)
            }
        }
    }

    fun loadOlderDm(conversationId: String) {
        val cur = _dmMessages.value[conversationId] ?: return
        if (cur.loadingOlder || !cur.hasMore) return
        val oldest = cur.list.firstOrNull { isServerId(it.id) }?.id ?: return
        val a = api ?: return
        _dmMessages.update { m ->
            val p = m[conversationId] ?: DmMessages()
            m + (conversationId to p.copy(loadingOlder = true))
        }
        scope.launch {
            try {
                val fetched = io { a.dmMessages(conversationId, beforeId = oldest, limit = PAGE_SIZE) }
                if (api !== a) return@launch
                _dmMessages.update { m ->
                    val prev = m[conversationId] ?: DmMessages()
                    val ids = prev.list.filter { isServerId(it.id) }.map { it.id }.toHashSet()
                    val add = fetched.filter { it.id !in ids }
                    m + (conversationId to prev.copy(
                        list = (add + prev.list).sortedBy { it.id },
                        loadingOlder = false,
                        hasMore = fetched.size >= PAGE_SIZE,
                    ))
                }
            } catch (e: Throwable) {
                if (api !== a) return@launch
                _dmMessages.update { m ->
                    val p = m[conversationId] ?: DmMessages()
                    m + (conversationId to p.copy(loadingOlder = false))
                }
                if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            }
        }
    }

    private fun upsertDmMessage(msg: DmMessage) {
        val cur = _dmMessages.value[msg.conversationId] ?: DmMessages()
        val list = cur.list
        clearSentPendingDm(msg.clientId)
        val next: List<DmMessage> = run {
            val byId = list.indexOfFirst { isServerId(it.id) && it.id == msg.id }
            if (byId >= 0) {
                list.toMutableList().also { it[byId] = msg.copy(sendState = SendState.SENT) }
            } else {
                val pendingIdx = if (msg.clientId.isNotEmpty()) list.indexOfFirst { !isServerId(it.id) && it.clientId == msg.clientId } else -1
                if (pendingIdx >= 0) list.toMutableList().also { it[pendingIdx] = msg.copy(sendState = SendState.SENT) }
                else list + msg.copy(sendState = SendState.SENT)
            }
        }.sortedBy { it.id }
        _dmMessages.value = _dmMessages.value + (msg.conversationId to cur.copy(list = next))
        _state.update { st ->
            val t = st.dmTyping[msg.conversationId]
            if (t != null && t.id == msg.user.id) st.copy(dmTyping = st.dmTyping - msg.conversationId) else st
        }
    }

    private fun clearSentPendingDm(clientId: String) {
        if (clientId.isEmpty()) return
        dmSentPending.remove(clientId)
        dmAckJobs.remove(clientId)?.cancel()
    }

    private fun markDmError(clientId: String, error: String) {
        if (clientId.isEmpty()) return
        dmSentPending.remove(clientId)
        dmAckJobs.remove(clientId)?.cancel()
        for ((cid, dm) in _dmMessages.value) {
            val idx = dm.list.indexOfFirst { !isServerId(it.id) && it.clientId == clientId }
            if (idx >= 0) {
                val next = dm.list.toMutableList()
                next[idx] = next[idx].copy(sendState = SendState.FAILED, localError = error)
                _dmMessages.value = _dmMessages.value + (cid to dm.copy(list = next))
                break
            }
        }
    }

    private fun sendPendingDmOverWs(msg: DmMessage) {
        val clientId = msg.clientId
        if (clientId.isEmpty()) return
        if (shouldUseHttpMessaging()) {
            sendDmOverHttp(msg)
            return
        }
        val ids = JSONArray()
        for (a in msg.attachments) ids.put(a.id)
        val payload = JSONObject()
            .put("type", "dm.send")
            .put("conversation_id", msg.conversationId)
            .put("content", msg.content)
            .put("client_id", clientId)
            .put("attachment_ids", ids)
        if (!ws.send(payload)) {
            if (TransportRuntime.decision(AtiService.MESSAGING).transport == TransportId.HTTPS) {
                sendDmOverHttp(msg)
            }
            return
        }
        dmSentPending.add(clientId)
        dmAckJobs.remove(clientId)?.cancel()
        dmAckJobs[clientId] = scope.launch {
            delay(MESSAGE_ACK_TIMEOUT_MS)
            dmAckJobs.remove(clientId)
            if (!dmSentPending.remove(clientId)) return@launch
            if (_state.value.connection.status != ConnStatus.ONLINE) return@launch
            if (TransportRuntime.decision(AtiService.MESSAGING).transport == TransportId.HTTPS) {
                sendDmOverHttp(msg)
            } else {
                markDmError(clientId, "timeout")
            }
        }
    }

    private fun onDmMessage(msg: DmMessage, conversation: DmConversation?) {
        val st = _state.value
        val meId = st.me?.id
        val mine = meId != null && msg.user.id == meId
        val focused = _state.value.viewingDmId == msg.conversationId
        upsertDmMessage(msg)
        if (conversation != null) {
            var conv = conversation
            if (focused && !mine) conv = conv.copy(unread = 0)
            updateDmConversation(conv, true)
        } else {
            val existing = _state.value.dms.firstOrNull { it.id == msg.conversationId }
            if (existing != null) {
                updateDmConversation(
                    existing.copy(
                        lastMessage = msg,
                        lastMessageAt = msg.createdAt,
                        unread = if (!mine && !focused) existing.unread + 1 else 0,
                    ),
                    true,
                )
            }
        }
        if (!mine) {
            if (focused) {
                markDmRead(msg.conversationId)
            } else {
                notifyDm(msg)
            }
        }
    }

    private fun notifyDm(msg: DmMessage) {
        val st = _state.value
        if (!st.notificationsEnabled) return
        if (st.viewingDmId == msg.conversationId) return
        val conv = st.dms.firstOrNull { it.id == msg.conversationId }
        val title = conv?.peer?.displayName?.ifEmpty { conv.peer.username } ?: msg.user.displayName.ifEmpty { msg.user.username }
        val body = if (msg.content.isNotBlank()) msg.content.take(180) else s("notify.attachment_only")
        notifier.notifyMessage("dm:${msg.conversationId}:${msg.id}", title, body, dmId = msg.conversationId)
    }

    private fun notifyMessage(msg: Message) {
        val st = _state.value
        if (!st.notificationsEnabled) return
        if (st.viewingChannelId == msg.channelId) return
        val meId = st.me?.id ?: return
        val ch = st.channels.firstOrNull { it.id == msg.channelId }
        val channelName = ch?.name ?: ""
        val mention = msg.mentionedUserIds.contains(meId)
        val title = if (mention) {
            Strings.t(st.language, "notify.mention_title", "user" to msg.user.displayName.ifEmpty { msg.user.username }, "channel" to channelName)
        } else {
            Strings.t(st.language, "notify.message_title", "user" to msg.user.displayName.ifEmpty { msg.user.username }, "channel" to channelName)
        }
        val body = if (msg.content.isNotBlank()) msg.content.take(180) else s("notify.attachment_only")
        notifier.notifyMessage("m:${msg.channelId}:${msg.id}", title, body, channelId = msg.channelId)
    }

    fun sendDmMessage(conversationId: String, content: String, attachments: List<Attachment> = emptyList()) {
        val st = _state.value
        val me = st.me ?: return
        stopDmTyping(conversationId)
        val conv = st.dms.firstOrNull { it.id == conversationId } ?: return
        if (!conv.canSend) {
            toast(ToastKind.ERROR, s("chat.blocked_dm"))
            return
        }
        val text = normalizeEmojiTextForSend(content.trim(), st.emojis)
        if (text.isEmpty() && attachments.isEmpty()) return
        val clientId = UUID.randomUUID().toString()
        val msg = DmMessage(
            id = TEMP_ID_BASE + tempId.incrementAndGet(),
            conversationId = conversationId,
            user = me.brief,
            content = text,
            clientId = clientId,
            createdAt = isoNow(),
            attachments = attachments,
            sendState = SendState.PENDING,
        )
        _dmMessages.update { m ->
            val prev = m[conversationId] ?: DmMessages()
            m + (conversationId to prev.copy(list = (prev.list + msg).sortedBy { it.id }))
        }
        sendPendingDmOverWs(msg)
    }

    fun retryDmMessage(clientId: String) {
        for ((cid, dm) in _dmMessages.value) {
            val idx = dm.list.indexOfFirst { !isServerId(it.id) && it.clientId == clientId }
            if (idx >= 0) {
                val next = dm.list.toMutableList()
                val msg = next[idx].copy(sendState = SendState.PENDING, localError = null)
                next[idx] = msg
                _dmMessages.value = _dmMessages.value + (cid to dm.copy(list = next))
                sendPendingDmOverWs(msg)
                return
            }
        }
    }

    fun markDmRead(conversationId: String, messageId: Long? = null) {
        val a = api ?: return
        val key = "dm:$conversationId:${messageId ?: "latest"}"
        if (!readInFlight.add(key)) return
        scope.launch {
            try {
                val conv = io { a.markDmRead(conversationId, messageId) }
                readInFlight.remove(key)
                if (api === a) updateDmConversation(conv, false)
            } catch (e: Throwable) {
                readInFlight.remove(key)
                handleAuthError(e)
            }
        }
    }

    suspend fun openDmWithUser(userId: String): String? {
        val a = api ?: return null
        return try {
            val conv = io { a.openDm(userId) }
            updateDmConversation(conv, true)
            conv.id
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            null
        }
    }

    // ------------------------------------------------------------------ friends

    private fun applyFriends(snap: FriendsSnapshot) {
        _state.update { it.copy(friends = applyLivePresenceTo(snap, it.users)) }
    }

    fun refreshFriends() {
        val a = api ?: return
        scope.launch {
            try {
                applyFriends(io { a.friends() })
            } catch (e: Throwable) {
                if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            }
        }
    }

    private fun socialOp(successToast: String? = null, block: (ApiClient) -> FriendsSnapshot) {
        val a = api ?: return
        scope.launch {
            try {
                val snap = io { block(a) }
                applyFriends(snap)
                if (successToast != null) toast(ToastKind.OK, s(successToast))
            } catch (e: Throwable) {
                if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            }
        }
    }

    fun sendFriendRequest(username: String) {
        socialOp("friends.request_sent") { it.sendFriendRequest(username.trim()) }
    }

    fun acceptFriendRequest(id: Long) = socialOp { it.acceptFriendRequest(id) }
    fun declineFriendRequest(id: Long) = socialOp { it.declineFriendRequest(id) }
    fun cancelFriendRequest(id: Long) = socialOp { it.cancelFriendRequest(id) }
    fun removeFriend(userId: String) = socialOp { it.removeFriend(userId) }
    fun blockUser(userId: String) = socialOp { it.blockUser(userId) }
    fun unblockUser(userId: String) = socialOp { it.unblockUser(userId) }

    suspend fun lookupUser(username: String): UserLookup? {
        val a = api ?: throw NetworkException("not connected")
        return try {
            io { a.lookupUser(username.trim()) }
        } catch (e: ApiException) {
            if (e.status == 404) null
            else {
                handleAuthError(e)
                throw e
            }
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    // ------------------------------------------------------------------ profile & uploads

    suspend fun saveProfile(
        displayName: String,
        bio: String,
        customStatus: String,
        presence: String,
        accentColor: String?,
        privacy: Privacy,
    ): Boolean {
        val a = api ?: return false
        return try {
            val patch = JSONObject()
                .put("display_name", displayName.trim())
                .put("bio", bio.trim())
                .put("custom_status", customStatus.trim())
                .put("presence", presence)
                .put("accent_color", accentColor?.trim()?.takeIf { it.isNotEmpty() } ?: JSONObject.NULL)
                .put(
                    "privacy",
                    JSONObject()
                        .put("bio", privacy.bio)
                        .put("status", privacy.status)
                        .put("activity", privacy.activity)
                        .put("voice", privacy.voice)
                )
            val (p, l) = io { a.updateProfile(patch) }
            applyOwnProfile(p, l)
            true
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            false
        }
    }

    suspend fun setPresence(presence: String): Boolean {
        val a = api ?: return false
        return try {
            val cur = _state.value.myProfile
            val patch = JSONObject().put("presence", presence)
            if (cur != null) patch.put("privacy", JSONObject().put("bio", cur.privacy.bio).put("status", cur.privacy.status).put("activity", cur.privacy.activity).put("voice", cur.privacy.voice))
            val (p, l) = io { a.updateProfile(patch) }
            applyOwnProfile(p, l)
            true
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            false
        }
    }

    suspend fun uploadProfileImage(kind: String, picked: PickedFile): Boolean {
        val a = api ?: return false
        return try {
            val (p, l) = io { a.uploadProfileImage(kind, picked.file, picked.name, picked.mime) }
            applyOwnProfile(p, l)
            true
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            false
        }
    }

    suspend fun deleteProfileImage(kind: String): Boolean {
        val a = api ?: return false
        return try {
            val (p, l) = io { a.deleteProfileImage(kind) }
            applyOwnProfile(p, l)
            true
        } catch (e: Throwable) {
            if (!handleAuthError(e)) toast(ToastKind.ERROR, errorText(e))
            false
        }
    }

    suspend fun fetchPublicProfile(userId: String): PublicProfile {
        val a = api ?: throw NetworkException("not connected")
        return try {
            io { a.publicProfile(userId) }
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    suspend fun uploadFile(picked: PickedFile, onProgress: (Long, Long) -> Unit): Attachment {
        val a = api ?: throw NetworkException("not connected")
        return try {
            io { a.upload(picked.file, picked.name, picked.mime) { l, t -> onProgress(l, t) } }
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    suspend fun searchGifs(query: String): GifSearchResponse {
        val a = api ?: throw NetworkException("not connected")
        return try {
            io { a.gifSearch(query) }
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    suspend fun ingestGif(id: String): Attachment {
        val a = api ?: throw NetworkException("not connected")
        return try {
            io { a.gifIngest(id) }
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    // ------------------------------------------------------------------ channels management

    suspend fun createChannel(name: String, kind: String, topic: String?): Channel {
        val a = api ?: throw NetworkException("not connected")
        return try {
            val ch = io { a.createChannel(name.trim(), kind, topic?.trim()?.takeIf { it.isNotEmpty() }) }
            _state.update { s -> if (s.channels.any { it.id == ch.id }) s else s.copy(channels = s.channels + ch) }
            ch
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    suspend fun updateChannel(id: String, patch: JSONObject): Channel {
        val a = api ?: throw NetworkException("not connected")
        return try {
            val ch = io { a.updateChannel(id, patch) }
            _state.update { s -> s.copy(channels = s.channels.map { if (it.id == id) ch else it }) }
            ch
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    suspend fun deleteChannel(id: String) {
        val a = api ?: throw NetworkException("not connected")
        try {
            io { a.deleteChannel(id) }
            onChannelDeleted(id)
        } catch (e: Throwable) {
            handleAuthError(e)
            throw e
        }
    }

    // ------------------------------------------------------------------ voice room events

    private fun onVoiceRoom(evt: JSONObject) {
        val room = parseVoiceSnapshot(evt.objOrNull("room"))
        _state.update { it.copy(voiceRoom = room, profileRevision = it.profileRevision + 1) }
        voice.onRoomSnapshot(room)
    }

    fun joinVoice(channelId: String) {
        val st = _state.value
        val ch = st.channels.firstOrNull { it.id == channelId } ?: return
        if (!canJoinVoice(ch)) {
            toast(ToastKind.ERROR, s("voice.no_permission"))
            return
        }
        if (st.connection.status != ConnStatus.ONLINE) {
            toast(ToastKind.ERROR, s("err_not_connected"))
            return
        }
        voice.join(channelId)
    }

    fun leaveVoice() {
        voice.leave()
    }

    // ------------------------------------------------------------------ music

    private fun botLang(): String = if (_state.value.language == "fa") "fa" else "en"

    fun musicCommand(channelId: String, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        lastMusicChannelId = channelId
        _state.update { it.copy(musicErrors = it.musicErrors - channelId) }
        val ok = ws.send(
            JSONObject()
                .put("type", "music.command")
                .put("channel_id", channelId)
                .put("text", trimmed)
                .put("lang", botLang())
        )
        if (!ok) toast(ToastKind.ERROR, s("err_not_connected"))
    }

    fun musicAction(channelId: String, action: String, payload: JSONObject = JSONObject()) {
        lastMusicChannelId = channelId
        _state.update { it.copy(musicErrors = it.musicErrors - channelId) }
        val obj = try {
            JSONObject(payload.toString())
        } catch (_: Throwable) {
            JSONObject()
        }
        obj.put("type", "music.$action")
        obj.put("channel_id", channelId)
        if (!ws.send(obj)) toast(ToastKind.ERROR, s("err_not_connected"))
    }

    fun musicQuery(channelId: String) {
        lastMusicChannelId = channelId
        ws.send(JSONObject().put("type", "music.state").put("channel_id", channelId))
    }

    fun clearMusicError(channelId: String) {
        _state.update { it.copy(musicErrors = it.musicErrors - channelId) }
    }

    fun musicSearch(channelId: String, query: String) {
        val q = query.trim()
        if (q.isEmpty()) return
        lastMusicChannelId = channelId
        val reqId = "s${musicSearchSeq.incrementAndGet()}"
        _state.update { it.copy(musicSearch = it.musicSearch + (channelId to MusicSearchUi(query = q, requestId = reqId, loading = true))) }
        val payload = JSONObject()
            .put("type", "music.search")
            .put("channel_id", channelId)
            .put("query", q)
            .put("lang", botLang())
            .put("request_id", reqId)
        if (!ws.send(payload)) {
            _state.update {
                it.copy(musicSearch = it.musicSearch + (channelId to MusicSearchUi(query = q, requestId = reqId, loading = false, error = s("err_not_connected"))))
            }
        }
    }

    fun clearMusicSearch(channelId: String) {
        _state.update { it.copy(musicSearch = it.musicSearch - channelId) }
    }

    private fun onMusicEvent(evt: JSONObject) {
        val stateObj = evt.objOrNull("state") ?: return
        val parsed = parseMusicState(stateObj)
        val channelId = evt.optStr("channel_id").ifEmpty { parsed.channelId }
        if (channelId.isEmpty()) return
        val st = if (parsed.channelId.isEmpty()) parsed.copy(channelId = channelId) else parsed
        val isQuery = evt.optBool("query")
        val cur = _state.value.music[channelId]
        if (cur != null && st.revision < cur.revision) return
        _state.update { s ->
            s.copy(
                music = s.music + (channelId to st),
                musicErrors = if (isQuery) s.musicErrors else s.musicErrors - channelId,
            )
        }
    }

    private fun onMusicSearchResults(evt: JSONObject) {
        val channelId = evt.optStr("channel_id")
        val reqId = evt.optStr("request_id")
        val results = evt.arrOrNull("results")?.objs()?.map { parseMusicSearchResult(it) } ?: emptyList()
        _state.update { st ->
            val cur = st.musicSearch[channelId]
            if (reqId.isNotEmpty() && cur != null && cur.requestId.isNotEmpty() && cur.requestId != reqId) return@update st
            val base = cur ?: MusicSearchUi(query = evt.optStr("query"), requestId = reqId)
            st.copy(
                musicSearch = st.musicSearch + (channelId to base.copy(
                    loading = false,
                    results = results,
                    error = if (results.isEmpty()) Strings.t(st.language, "music.no_results") else null,
                ))
            )
        }
    }

    private fun onMusicSearchError(evt: JSONObject) {
        val channelId = evt.optStr("channel_id")
        val reqId = evt.optStr("request_id")
        val message = evt.optStr("message").ifEmpty { s("music.no_results") }
        _state.update { st ->
            val cur = st.musicSearch[channelId]
            if (reqId.isNotEmpty() && cur != null && cur.requestId.isNotEmpty() && cur.requestId != reqId) return@update st
            val base = cur ?: MusicSearchUi(query = evt.optStr("query"), requestId = reqId)
            st.copy(musicSearch = st.musicSearch + (channelId to base.copy(loading = false, results = emptyList(), error = message)))
        }
    }

    private fun onErrorEvent(evt: JSONObject) {
        val code = evt.optStr("code")
        val message = evt.optStr("message")
        val reason = evt.optStr("reason")
        when (code) {
            "voice_error" -> voice.onServerError(message)
            "share_error" -> voice.onServerError(message)
            "music_error" -> {
                val cid = lastMusicChannelId
                if (cid != null) {
                    _state.update { it.copy(musicErrors = it.musicErrors + (cid to MusicError(reason.ifEmpty { "internal" }, message))) }
                }
                toast(ToastKind.ERROR, message.ifEmpty { s("music.error_title") })
            }
            "rate_limited" -> {
                val lower = message.lowercase()
                val cid = lastMusicChannelId
                val musicRelated = lower.contains("music") || lower.contains("search") || lower.contains("command")
                if (cid != null && musicRelated) {
                    _state.update { it.copy(musicErrors = it.musicErrors + (cid to MusicError("rate_limited", message.ifEmpty { s("err_rate_limited_short") }))) }
                }
                toast(ToastKind.ERROR, message.ifEmpty { s("err_rate_limited_short") })
            }
            else -> if (message.isNotEmpty()) toast(ToastKind.ERROR, message)
        }
    }
}
