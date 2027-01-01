package com.siow.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.HeadsetMic
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.QueueMusic
import androidx.compose.material.icons.filled.Repeat
import androidx.compose.material.icons.filled.RepeatOne
import androidx.compose.material.icons.filled.ScreenShare
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Shuffle
import androidx.compose.material.icons.filled.SkipNext
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.VolumeOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.siow.mobile.data.AppState
import com.siow.mobile.data.Channel as SiowChannel
import com.siow.mobile.data.ConnStatus
import com.siow.mobile.data.MusicSearchResult
import com.siow.mobile.data.MusicState
import com.siow.mobile.data.MusicTrack
import com.siow.mobile.data.Store
import com.siow.mobile.data.UserBrief
import com.siow.mobile.data.VoiceMember
import com.siow.mobile.util.Fmt
import com.siow.mobile.voice.VoiceEngine
import com.siow.mobile.voice.VoiceUiState
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.webrtc.RendererCommon
import org.webrtc.SurfaceViewRenderer

// ------------------------------------------------------------------ voice home (channel list)

@Composable
fun VoiceHome(
    store: Store,
    state: AppState,
    voiceUi: VoiceUiState,
    onOpenRoom: (SiowChannel) -> Unit,
) {
    val channels = remember(state.channels) { state.channels.filter { it.isVoice }.sortedBy { it.position } }
    val snapshot = state.voiceRoom
    val inCall = voiceUi.desiredChannelId != null

    Column(Modifier.fillMaxSize().background(SiowColors.Bg).statusBarsPadding()) {
        SiowScreenHeader(
            title = tr("voice.title"),
            subtitle = if (inCall) {
                val activeName = state.channels.firstOrNull { it.id == (voiceUi.desiredChannelId ?: voiceUi.roomChannelId) }?.name
                if (activeName != null) tr("voice.active_room", "channel" to "#$activeName") else tr("voice.title")
            } else {
                tr("voice.channels_title")
            },
            trailing = { ConnectionPill(state) },
        )

        if (channels.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                if (!state.connection.everConnected) {
                    LoadingState(tr("loading"))
                } else {
                    EmptyState(
                        icon = Icons.Default.GraphicEq,
                        title = tr("voice.no_voice_channels"),
                    )
                }
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(bottom = 24.dp),
            ) {
                items(channels, key = { it.id }) { ch ->
                    val here = snapshot.channelId == ch.id
                    val members = when {
                        voiceUi.roomChannelId == ch.id && voiceUi.members.isNotEmpty() -> voiceUi.members
                        here -> snapshot.members
                        else -> emptyList()
                    }
                    val live = members.isNotEmpty()
                    val joinedHere = voiceUi.joined && voiceUi.desiredChannelId == ch.id
                    val joiningHere = !joinedHere && voiceUi.desiredChannelId == ch.id
                    val canJoin = store.canJoinVoice(ch)
                    val rowShape = RoundedCornerShape(16.dp)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 4.dp)
                            .clip(rowShape)
                            .background(
                                when {
                                    joinedHere -> SiowColors.Success.copy(alpha = 0.08f)
                                    else -> SiowColors.Surface
                                }
                            )
                            .border(
                                1.dp,
                                when {
                                    joinedHere -> SiowColors.Success.copy(alpha = 0.35f)
                                    joiningHere -> SiowColors.Warning.copy(alpha = 0.3f)
                                    live -> SiowColors.Outline
                                    else -> SiowColors.OutlineSoft
                                },
                                rowShape,
                            )
                            .clickable { onOpenRoom(ch) }
                            .padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .background(
                                    when {
                                        joinedHere -> SiowColors.Success.copy(alpha = 0.16f)
                                        joiningHere -> SiowColors.Warning.copy(alpha = 0.14f)
                                        else -> SiowColors.Accent.copy(alpha = 0.12f)
                                    }
                                ),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                Icons.Default.GraphicEq,
                                contentDescription = null,
                                tint = when {
                                    joinedHere -> SiowColors.Success
                                    joiningHere -> SiowColors.Warning
                                    else -> SiowColors.Accent
                                },
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        Column(Modifier.weight(1f)) {
                            Text(
                                text = ch.name,
                                style = MaterialTheme.typography.titleMedium.copy(fontSize = 15.sp, lineHeight = 20.sp),
                                color = SiowColors.Text,
                                fontWeight = if (live || joinedHere || joiningHere) FontWeight.Bold else FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val subtitle = when {
                                joinedHere -> tr("voice.connected")
                                joiningHere -> tr("voice.joining")
                                live -> tr("voice.members", "n" to members.size)
                                !canJoin -> tr("voice.no_permission")
                                else -> tr("voice.empty_room")
                            }
                            Text(
                                text = subtitle,
                                style = MaterialTheme.typography.bodySmall,
                                color = when {
                                    joinedHere -> SiowColors.Success
                                    joiningHere -> SiowColors.Warning
                                    else -> SiowColors.Muted
                                },
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (live) {
                            Row(horizontalArrangement = Arrangement.spacedBy((-8).dp)) {
                                for (m in members.take(3)) {
                                    Box(
                                        Modifier
                                            .size(28.dp)
                                            .clip(CircleShape)
                                            .border(2.dp, SiowColors.Bg, CircleShape)
                                    ) {
                                        SiowAvatar(
                                            initials = m.user.initials,
                                            colorHex = m.user.avatarColor,
                                            accentHex = m.user.accent,
                                            avatarUrl = m.user.avatarUrl,
                                            size = 28.dp,
                                        )
                                    }
                                }
                            }
                            if (members.size > 3) {
                                Pill("+${members.size - 3}", SiowColors.TextDim)
                            }
                        }
                        if (live) Pill(tr("chats.live"), SiowColors.Danger, filled = true)
                    }
                }
            }
        }
    }
}

// ------------------------------------------------------------------ voice room

@Composable
fun VoiceRoomScreen(
    store: Store,
    state: AppState,
    voiceUi: VoiceUiState,
    channel: SiowChannel,
    onBack: () -> Unit,
    onJoin: () -> Unit,
    onOpenProfile: (String) -> Unit,
    onReturnToCall: () -> Unit,
) {
    val lang = LocalLang.current
    val online = state.connection.status == ConnStatus.ONLINE
    val inThisCall = voiceUi.desiredChannelId == channel.id
    val connectedHere = voiceUi.joined && inThisCall
    val joiningHere = voiceUi.joining && (voiceUi.desiredChannelId == channel.id || voiceUi.roomChannelId == channel.id)
    val snapshot = state.voiceRoom
    val snapshotHere = snapshot.channelId == channel.id
    val members: List<VoiceMember> = when {
        inThisCall && voiceUi.members.isNotEmpty() -> voiceUi.members
        snapshotHere -> snapshot.members
        else -> emptyList()
    }
    val sharerId: String? = when {
        inThisCall -> voiceUi.sharerUserId ?: snapshot.sharerUserId.takeIf { snapshotHere }
        snapshotHere -> snapshot.sharerUserId
        else -> voiceUi.sharerUserId.takeIf { voiceUi.roomChannelId == channel.id }
    }
    val canJoin = store.canJoinVoice(channel)
    val canMusic = store.canUseMusic(channel)
    val myId = state.me?.id
    val inOtherCall = voiceUi.desiredChannelId != null && voiceUi.desiredChannelId != channel.id

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(SiowColors.Bg)
            .imePadding(),
    ) {
        // ------------------------------------------------------------ header
        Surface(color = SiowColors.Surface, contentColor = SiowColors.Text) {
            Column {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .statusBarsPadding()
                        .padding(start = 4.dp, end = 10.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = tr("back"), tint = SiowColors.Text)
                    }
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .background(
                                when {
                                    connectedHere -> SiowColors.Success.copy(alpha = 0.16f)
                                    joiningHere -> SiowColors.Warning.copy(alpha = 0.14f)
                                    else -> SiowColors.Accent.copy(alpha = 0.12f)
                                }
                            ),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            Icons.Default.GraphicEq,
                            contentDescription = null,
                            tint = when {
                                connectedHere -> SiowColors.Success
                                joiningHere -> SiowColors.Warning
                                else -> SiowColors.Accent
                            },
                            modifier = Modifier.size(20.dp),
                        )
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            text = channel.name,
                            style = MaterialTheme.typography.titleMedium,
                            color = SiowColors.Text,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = when {
                                connectedHere -> tr("voice.connected")
                                joiningHere -> tr("voice.joining")
                                members.isNotEmpty() -> tr("voice.members", "n" to members.size)
                                else -> tr("voice.room")
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = when {
                                connectedHere -> SiowColors.Success
                                joiningHere -> SiowColors.Warning
                                else -> SiowColors.Muted
                            },
                            maxLines = 1,
                        )
                    }
                    ConnectionPill(state)
                }
                androidx.compose.material3.HorizontalDivider(color = SiowColors.OutlineSoft, thickness = 1.dp)
            }
        }

        Column(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Notices / errors
            val localErr = voiceUi.localError
            if (localErr != null) {
                val text = if (localErr.startsWith("@")) {
                    store.str(localErr.removePrefix("@"))
                } else {
                    tr("voice.error_prefix", "message" to localErr)
                }
                InlineError(text)
            }
            if (inThisCall && !online) {
                InlineError(tr("voice.reconnecting"))
            }
            if (inOtherCall) {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = SiowColors.Success.copy(alpha = 0.12f),
                    border = BorderStroke(1.dp, SiowColors.Success.copy(alpha = 0.35f)),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Default.HeadsetMic, contentDescription = null, tint = SiowColors.Success, modifier = Modifier.size(18.dp))
                        Text(
                            text = tr("voice.active_room", "channel" to "#" + (state.channels.firstOrNull { it.id == voiceUi.desiredChannelId }?.name ?: "")),
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.Success,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        TextButton(onClick = onReturnToCall) { Text(tr("voice.return_to_call"), color = SiowColors.Success, fontWeight = FontWeight.SemiBold) }
                    }
                }
            }

            // ------------------------------------------------------------ participants
            if (members.isEmpty()) {
                Surface(
                    shape = RoundedCornerShape(18.dp),
                    color = SiowColors.Surface,
                    border = BorderStroke(1.dp, SiowColors.OutlineSoft),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 26.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Box(
                            Modifier.size(58.dp).clip(CircleShape).background(SiowColors.AccentSoft),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(Icons.Default.HeadsetMic, contentDescription = null, tint = SiowColors.Accent, modifier = Modifier.size(28.dp))
                        }
                        Spacer(Modifier.height(12.dp))
                        Text(
                            tr("voice.empty_room"),
                            style = MaterialTheme.typography.bodyMedium,
                            color = SiowColors.TextDim,
                            textAlign = TextAlign.Center,
                        )
                    }
                }
            } else {
                SectionTitle(tr("voice.members", "n" to members.size), Modifier.padding(horizontal = 2.dp))
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (m in members) {
                        val uid = m.user.id
                        val speaking = connectedHere && uid in voiceUi.speaking && !m.muted && !m.deafened
                        val peerState = if (inThisCall) voiceUi.peerStates[uid] else null
                        val peerErr = if (inThisCall) voiceUi.peerErrors[uid] else null
                        val peerMedia = if (inThisCall) voiceUi.peerMedia[uid] else null
                        val peerEnc = if (inThisCall) voiceUi.peerEncryption[uid] else null
                        val isMe = uid == myId
                        val isBot = uid == VoiceEngine.MUSIC_BOT_ID
                        val displayName = m.user.displayName.ifBlank { m.user.username }
                        val memberShape = RoundedCornerShape(18.dp)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(memberShape)
                                .background(SiowColors.Surface)
                                .border(
                                    1.dp,
                                    if (speaking) SiowColors.Success.copy(alpha = 0.4f) else SiowColors.OutlineSoft,
                                    memberShape,
                                )
                                .then(
                                    if (isBot) Modifier else Modifier.clickable { onOpenProfile(uid) }
                                )
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(46.dp)
                                    .clip(CircleShape)
                                    .then(if (speaking) Modifier.border(2.dp, SiowColors.Success, CircleShape) else Modifier)
                                    .padding(2.dp),
                            ) {
                                SiowAvatar(
                                    initials = if (isBot) "M" else m.user.initials,
                                    colorHex = if (isBot) "#3DDC97" else m.user.avatarColor,
                                    accentHex = if (isBot) "#1FA97A" else m.user.accent,
                                    avatarUrl = if (isBot) null else m.user.avatarUrl,
                                    size = 42.dp,
                                )
                            }
                            Column(Modifier.weight(1f)) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(
                                        text = if (isBot) "Siow Music" else displayName,
                                        style = MaterialTheme.typography.titleSmall,
                                        color = if (speaking) SiowColors.Success else SiowColors.Text,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (isMe) Pill(tr("voice.you"), SiowColors.Accent2)
                                    if (m.sharing) Pill(tr("voice.sharing"), SiowColors.Danger, filled = true)
                                }
                                val sub = when {
                                    isBot -> "\u2066@siow-music-bot\u2069"
                                    m.deafened -> tr("voice.deafened") + " · " + tr("voice.muted")
                                    m.muted -> tr("voice.muted")
                                    else -> atHandle(m.user.username)
                                }
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(
                                        text = sub,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = SiowColors.Muted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (!peerState.isNullOrBlank() && peerState != "connected") {
                                        val label = when (peerState) {
                                            "new", "connecting", "connected", "disconnected", "failed", "closed" -> tr("voice.status_$peerState")
                                            else -> peerState
                                        }
                                        val bad = peerState == "failed" || peerState == "disconnected"
                                        Text(
                                            text = label,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = if (bad) SiowColors.Warning else SiowColors.Muted,
                                            maxLines = 1,
                                        )
                                    }
                                }
                                if (!peerErr.isNullOrBlank()) {
                                    val eText = if (peerErr.startsWith("@")) store.str(peerErr.removePrefix("@")) else peerErr
                                    Text(eText, style = MaterialTheme.typography.labelSmall, color = SiowColors.Danger, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                                if (!isMe && !isBot && (peerMedia != null || peerEnc != null)) {
                                    val parts = ArrayList<String>()
                                    if (peerMedia != null) {
                                        parts.add(peerMedia.transport?.wire ?: tr("voice.diag_unknown"))
                                        parts.add(if (peerMedia.mediaVerified) tr("voice.diag_rtp_ok") else tr("voice.diag_rtp_wait"))
                                        parts.add(tr("voice.diag_gather") + ": " + iceGatherLabel(peerMedia.iceGathering))
                                        if (!peerMedia.iceGatherError.isNullOrBlank()) {
                                            parts.add(tr("voice.diag_ice_error") + " " + peerMedia.iceGatherError)
                                        }
                                    }
                                    if (peerEnc != null) parts.add(encryptionLabel(peerEnc.status))
                                    Text(
                                        text = parts.joinToString(" · "),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (peerMedia?.mediaVerified == true) SiowColors.Success else SiowColors.Muted,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    val diagErr = peerMedia?.lastError
                                    if (!diagErr.isNullOrBlank()) {
                                        Text(
                                            text = tr("voice.diag_last_error") + ": " + diagErr,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = SiowColors.Warning,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                            if (m.deafened) {
                                Icon(Icons.Default.VolumeOff, contentDescription = tr("voice.deafened"), tint = SiowColors.Danger, modifier = Modifier.size(18.dp))
                            } else if (m.muted) {
                                Icon(Icons.Default.MicOff, contentDescription = tr("voice.muted"), tint = SiowColors.Danger, modifier = Modifier.size(18.dp))
                            }
                            if (m.sharing) {
                                Icon(Icons.Default.ScreenShare, contentDescription = tr("voice.sharing"), tint = SiowColors.Accent2, modifier = Modifier.size(18.dp))
                            }
                        }
                    }
                }
            }

            // ------------------------------------------------------------ screen share
            if (!sharerId.isNullOrBlank()) {
                val sharerName = members.firstOrNull { it.user.id == sharerId }?.user?.let { u -> u.displayName.ifBlank { u.username } }
                SectionTitle(tr("voice.sharing") + if (sharerName != null) " · $sharerName" else "", Modifier.padding(horizontal = 2.dp))
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .aspectRatio(16f / 9f)
                        .clip(RoundedCornerShape(16.dp))
                        .background(Color.Black)
                        .border(1.dp, SiowColors.OutlineSoft, RoundedCornerShape(16.dp)),
                ) {
                    ScreenShareView(
                        voice = store.voice,
                        sharerId = sharerId,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }

            // ------------------------------------------------------------ music panel
            if (canMusic) {
                MusicPanel(store = store, state = state, channel = channel)
            } else {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = SiowColors.Surface,
                    border = BorderStroke(1.dp, SiowColors.OutlineSoft),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(Icons.Default.MusicNote, contentDescription = null, tint = SiowColors.Muted, modifier = Modifier.size(18.dp))
                        Text(tr("music.permission_denied"), style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
        }

        // ------------------------------------------------------------ voice controls
        Surface(color = SiowColors.Surface, contentColor = SiowColors.Text, tonalElevation = 3.dp) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp)) {
                if (connectedHere || joiningHere) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceEvenly,
                    ) {
                        CallControl(
                            icon = if (voiceUi.muted) Icons.Default.MicOff else Icons.Default.Mic,
                            label = if (voiceUi.muted) tr("voice.unmute") else tr("voice.mute"),
                            active = voiceUi.muted,
                            enabled = connectedHere,
                            onClick = { store.voice.toggleMute() },
                        )
                        CallControl(
                            icon = if (voiceUi.deafened) Icons.Default.VolumeOff else Icons.AutoMirrored.Filled.VolumeUp,
                            label = if (voiceUi.deafened) tr("voice.undeafen") else tr("voice.deafen"),
                            active = voiceUi.deafened,
                            enabled = connectedHere,
                            onClick = { store.voice.toggleDeafen() },
                        )
                        CallControl(
                            icon = Icons.Default.CallEnd,
                            label = tr("voice.leave_call"),
                            active = false,
                            danger = true,
                            enabled = true,
                            onClick = { store.leaveVoice() },
                        )
                    }
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        SiowButton(
                            text = if (joiningHere) tr("voice.joining") else tr("voice.join_channel"),
                            onClick = onJoin,
                            enabled = canJoin && online && !voiceUi.joining,
                            loading = joiningHere,
                            icon = if (!joiningHere) Icons.Default.HeadsetMic else null,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        if (!canJoin) {
                            Text(
                                tr("voice.no_permission"),
                                style = MaterialTheme.typography.bodySmall,
                                color = SiowColors.Muted,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun CallControl(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    active: Boolean,
    enabled: Boolean = true,
    danger: Boolean = false,
    onClick: () -> Unit,
) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val bg = when {
            !enabled -> SiowColors.Surface3.copy(alpha = 0.5f)
            danger -> SiowColors.DangerSolid
            active -> SiowColors.Accent
            else -> SiowColors.Surface3
        }
        val fg = when {
            !enabled -> SiowColors.Muted
            danger -> SiowColors.OnDanger
            active -> SiowColors.AccentInk
            else -> SiowColors.Text
        }
        Box(
            modifier = Modifier
                .size(52.dp)
                .clip(CircleShape)
                .background(bg)
                .then(if (enabled) Modifier.border(1.dp, fg.copy(alpha = 0.12f), CircleShape) else Modifier)
                .clickable(enabled = enabled, onClick = onClick),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = label, tint = fg, modifier = Modifier.size(23.dp))
        }
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = if (enabled) SiowColors.TextDim else SiowColors.Muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            textAlign = TextAlign.Center,
        )
    }
}

@Composable
private fun ScreenShareView(
    voice: VoiceEngine,
    sharerId: String,
    modifier: Modifier = Modifier,
) {
    var renderer by remember(sharerId) { mutableStateOf<SurfaceViewRenderer?>(null) }
    DisposableEffect(sharerId) {
        onDispose {
            val r = renderer
            renderer = null
            if (r != null) {
                try {
                    voice.detachRenderer(sharerId, r)
                } catch (_: Throwable) {
                }
                try {
                    r.release()
                } catch (_: Throwable) {
                }
            }
        }
    }
    AndroidView(
        modifier = modifier,
        factory = { ctx ->
            val view = SurfaceViewRenderer(ctx)
            try {
                view.init(voice.eglContext(), null)
                view.setScalingType(RendererCommon.ScalingType.SCALE_ASPECT_FIT)
                view.setEnableHardwareScaler(true)
                view.setMirror(false)
                renderer = view
                voice.attachRenderer(sharerId, view)
            } catch (_: Throwable) {
            }
            view
        },
    )
}

// ------------------------------------------------------------------ music panel

@Composable
private fun MusicPanel(
    store: Store,
    state: AppState,
    channel: SiowChannel,
) {
    val lang = LocalLang.current
    val scope = rememberCoroutineScope()
    val channelId = channel.id
    val music: MusicState? = state.music[channelId]
    val musicError = state.musicErrors[channelId]
    val search = state.musicSearch[channelId]

    var searchQuery by rememberSaveable(channelId) { mutableStateOf("") }
    var command by rememberSaveable(channelId) { mutableStateOf("") }
    var now by remember { mutableStateOf(System.currentTimeMillis()) }

    LaunchedEffect(channelId) {
        store.musicQuery(channelId)
    }
    LaunchedEffect(music?.status, music?.currentTrack?.id) {
        while (true) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Icon(Icons.Default.MusicNote, contentDescription = null, tint = SiowColors.Success, modifier = Modifier.size(20.dp))
            Text(tr("music.title"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
            if (music?.active == true) {
                Pill(
                    text = tr("music.listeners", "n" to music.listeners),
                    color = SiowColors.Success,
                )
            }
        }

        val topError = musicError ?: music?.error
        if (topError != null) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                InlineError(
                    text = tr("music.error_title") + ": " + (topError.message.ifBlank { topError.code }),
                    modifier = Modifier.weight(1f),
                )
                IconButton(onClick = {
                    store.clearMusicError(channelId)
                }, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Default.Close, contentDescription = tr("close"), tint = SiowColors.Muted, modifier = Modifier.size(18.dp))
                }
            }
        }

        // ------------------------------------------------------------ current track
        val track = music?.currentTrack
        val status = music?.status ?: "idle"
        val statusKey = when (status) {
            "idle", "loading", "buffering", "playing", "paused", "error" -> "music.status_$status"
            else -> "music.status_idle"
        }
        val statusColor = when (status) {
            "playing" -> SiowColors.Success
            "paused" -> SiowColors.Warning
            "error" -> SiowColors.Danger
            "loading", "buffering" -> SiowColors.Accent2
            else -> SiowColors.Muted
        }
        Surface(
            shape = RoundedCornerShape(18.dp),
            color = SiowColors.Surface,
            border = BorderStroke(1.dp, SiowColors.OutlineSoft),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                if (track == null) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Box(
                            modifier = Modifier.size(48.dp).clip(RoundedCornerShape(14.dp)).background(SiowColors.Surface2),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(Icons.Default.MusicNote, contentDescription = null, tint = SiowColors.Muted, modifier = Modifier.size(24.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(tr("music.nothing_playing"), style = MaterialTheme.typography.bodyMedium, color = SiowColors.TextDim)
                            Text(tr(statusKey), style = MaterialTheme.typography.labelSmall, color = statusColor)
                        }
                        if (status == "loading" || status == "buffering") {
                            CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                        }
                    }
                } else {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        Box(
                            modifier = Modifier
                                .size(58.dp)
                                .clip(RoundedCornerShape(16.dp))
                                .background(SiowColors.OwnBubble),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(Icons.Default.MusicNote, contentDescription = null, tint = Color.White, modifier = Modifier.size(28.dp))
                        }
                        Column(Modifier.weight(1f)) {
                            Text(
                                text = track.title.ifBlank { tr("music.title") },
                                style = MaterialTheme.typography.titleSmall,
                                color = SiowColors.Text,
                                fontWeight = FontWeight.Bold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = track.artist.ifBlank { "-" },
                                style = MaterialTheme.typography.bodySmall,
                                color = SiowColors.TextDim,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Spacer(Modifier.height(4.dp))
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Pill(tr(statusKey), statusColor, filled = status == "playing")
                                if (track.isLive) Pill(tr("music.live"), SiowColors.Danger, filled = true)
                                if (track.source == "radio") Pill(tr("music.radio"), SiowColors.Accent2)
                                if (status == "loading" || status == "buffering") {
                                    CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 1.5.dp, modifier = Modifier.size(12.dp))
                                }
                            }
                        }
                    }

                    val reqName = track.requestedBy?.let { u -> u.displayName.ifBlank { u.username } }
                    if (!reqName.isNullOrBlank()) {
                        Text(
                            text = tr("music.requested_by", "name" to reqName),
                            style = MaterialTheme.typography.labelSmall,
                            color = SiowColors.Muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }

                    val duration = track.durationMs ?: 0L
                    if (duration > 0 && !track.isLive) {
                        val extra = if (music != null && status == "playing" && music.positionUpdatedAt > 0) {
                            (now - music.positionUpdatedAt).coerceAtLeast(0L)
                        } else 0L
                        val pos = ((music?.positionMs ?: 0L) + extra).coerceIn(0L, duration)
                        val fraction = (pos.toFloat() / duration.toFloat()).coerceIn(0f, 1f)
                        LinearProgressIndicator(
                            progress = { fraction },
                            modifier = Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)),
                            color = SiowColors.Accent,
                            trackColor = SiowColors.Surface3,
                        )
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(Fmt.duration(pos), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted)
                            Text(Fmt.duration(duration), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted)
                        }
                    }
                }

                // ------------------------------------------------------------ transport controls
                if (music != null) {
                    val queueSize = music.queue.size
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        if (status == "playing") {
                            MusicTransport(
                                icon = Icons.Default.Pause,
                                label = tr("music.pause"),
                                enabled = music.active || track != null,
                                highlighted = true,
                            ) { store.musicAction(channelId, "pause") }
                        } else {
                            MusicTransport(
                                icon = Icons.Default.PlayArrow,
                                label = tr("music.resume"),
                                enabled = track != null || queueSize > 0,
                                highlighted = true,
                            ) { store.musicAction(channelId, "resume") }
                        }
                        MusicTransport(
                            icon = Icons.Default.SkipNext,
                            label = tr("music.skip"),
                            enabled = track != null || queueSize > 0,
                        ) { store.musicAction(channelId, "skip") }
                        MusicTransport(
                            icon = Icons.Default.Stop,
                            label = tr("music.stop"),
                            enabled = music.active || track != null,
                        ) { store.musicAction(channelId, "stop") }
                        MusicTransport(
                            icon = Icons.Default.Shuffle,
                            label = if (music.shuffle) tr("music.shuffle_on") else tr("music.shuffle_off"),
                            enabled = true,
                            highlighted = music.shuffle,
                        ) { store.musicAction(channelId, "shuffle", JSONObject().put("enabled", !music.shuffle)) }
                        val repeatMode = music.repeat
                        val repeatKey = when (repeatMode) {
                            "all" -> "music.repeat_all"
                            "one" -> "music.repeat_one"
                            else -> "music.repeat_off"
                        }
                        MusicTransport(
                            icon = if (repeatMode == "one") Icons.Default.RepeatOne else Icons.Default.Repeat,
                            label = tr(repeatKey),
                            enabled = true,
                            highlighted = repeatMode != "off",
                        ) {
                            val next = when (repeatMode) {
                                "off" -> "all"
                                "all" -> "one"
                                else -> "off"
                            }
                            store.musicAction(channelId, "repeat", JSONObject().put("mode", next))
                        }
                        MusicTransport(
                            icon = Icons.Default.QueueMusic,
                            label = tr("music.clear"),
                            enabled = queueSize > 0,
                        ) { store.musicAction(channelId, "clear") }
                    }

                    // Volume
                    var volume by remember(music.volume, channelId) { mutableStateOf(music.volume.coerceIn(0, 100).toFloat()) }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Filled.VolumeUp, contentDescription = tr("music.volume"), tint = SiowColors.TextDim, modifier = Modifier.size(18.dp))
                        Slider(
                            value = volume,
                            onValueChange = { volume = it },
                            onValueChangeFinished = {
                                store.musicAction(
                                    channelId,
                                    "volume",
                                    JSONObject().put("volume", volume.roundToInt().coerceIn(0, 100)),
                                )
                            },
                            valueRange = 0f..100f,
                            modifier = Modifier.weight(1f),
                            colors = SliderDefaults.colors(
                                thumbColor = SiowColors.Accent,
                                activeTrackColor = SiowColors.Accent,
                                inactiveTrackColor = SiowColors.Surface3,
                            ),
                        )
                        Text(
                            "${volume.roundToInt()}%",
                            style = MaterialTheme.typography.labelSmall,
                            color = SiowColors.TextDim,
                            modifier = Modifier.width(36.dp),
                            textAlign = TextAlign.End,
                        )
                    }
                }
            }
        }

        // ------------------------------------------------------------ queue
        if (music != null) {
            val upcoming = music.queue
            SectionTitle(
                text = tr("music.up_next") + if (upcoming.isNotEmpty()) " (${upcoming.size})" else "",
                modifier = Modifier.padding(horizontal = 2.dp),
            )
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = SiowColors.Surface,
                border = BorderStroke(1.dp, SiowColors.OutlineSoft),
                modifier = Modifier.fillMaxWidth(),
            ) {
                if (upcoming.isEmpty()) {
                    Text(
                        tr("music.queue_empty"),
                        style = MaterialTheme.typography.bodySmall,
                        color = SiowColors.Muted,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 14.dp),
                    )
                } else {
                    Column(Modifier.fillMaxWidth()) {
                        for ((idx, t) in upcoming.withIndex()) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    "${idx + 1}",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = SiowColors.Muted,
                                    modifier = Modifier.width(20.dp),
                                )
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        t.title.ifBlank { "-" },
                                        style = MaterialTheme.typography.titleSmall,
                                        color = SiowColors.Text,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        t.artist.ifBlank { "-" } + (t.durationMs?.let { d -> if (d > 0) " · " + Fmt.duration(d) else "" } ?: ""),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = SiowColors.Muted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                IconButton(
                                    onClick = {
                                        if (t.id.isNotBlank()) {
                                            store.musicAction(channelId, "remove", JSONObject().put("track_id", t.id))
                                        }
                                    },
                                    modifier = Modifier.size(34.dp),
                                ) {
                                    Icon(Icons.Default.Close, contentDescription = tr("music.remove"), tint = SiowColors.Muted, modifier = Modifier.size(17.dp))
                                }
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                    }
                }
            }
        }

        // ------------------------------------------------------------ search
        SectionTitle(text = tr("music.search"), modifier = Modifier.padding(horizontal = 2.dp))
        Text(
            tr("music.search_hint"),
            style = MaterialTheme.typography.labelSmall,
            color = SiowColors.Muted,
            modifier = Modifier.padding(horizontal = 2.dp),
        )
        SiowField(
            value = searchQuery,
            onValueChange = { searchQuery = it.take(100) },
            placeholder = tr("music.search_placeholder"),
            leadingIcon = { Icon(Icons.Default.Search, null, tint = SiowColors.Muted, modifier = Modifier.size(19.dp)) },
            trailingIcon = {
                IconButton(
                    onClick = {
                        val q = searchQuery.trim()
                        if (q.isNotEmpty()) store.musicSearch(channelId, q)
                    },
                    enabled = searchQuery.trim().isNotEmpty() && search?.loading != true,
                ) {
                    Icon(Icons.AutoMirrored.Filled.Send, contentDescription = tr("search"), tint = SiowColors.Accent2, modifier = Modifier.size(19.dp))
                }
            },
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = {
                val q = searchQuery.trim()
                if (q.isNotEmpty()) store.musicSearch(channelId, q)
            }),
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(50),
        )
        if (search != null) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = SiowColors.Surface,
                border = BorderStroke(1.dp, SiowColors.OutlineSoft),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp, top = 6.dp, bottom = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = tr("chat.search_results") + ": " + search.query,
                            style = MaterialTheme.typography.labelMedium,
                            color = SiowColors.TextDim,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        IconButton(onClick = { store.clearMusicSearch(channelId) }, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.Default.Close, contentDescription = tr("close"), tint = SiowColors.Muted, modifier = Modifier.size(17.dp))
                        }
                    }
                    when {
                        search.loading -> LoadingState(tr("music.searching"))
                        !search.error.isNullOrBlank() -> Text(
                            search.error ?: "",
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.Danger,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                        )
                        search.results.isEmpty() -> Text(
                            tr("music.no_results"),
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.Muted,
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 12.dp),
                        )
                        else -> {
                            for (r in search.results) {
                                MusicResultRow(result = r) {
                                    store.musicCommand(channelId, "/play ${r.index}")
                                }
                            }
                            Spacer(Modifier.height(4.dp))
                        }
                    }
                }
            }
        }

        // ------------------------------------------------------------ command input
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SiowField(
                value = command,
                onValueChange = { command = it.take(200) },
                placeholder = "/play, /pause, /skip, /queue …",
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = {
                    val c = command.trim()
                    if (c.isNotEmpty()) {
                        store.musicCommand(channelId, c)
                        command = ""
                    }
                }),
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(50),
            )
            IconButton(
                onClick = {
                    val c = command.trim()
                    if (c.isNotEmpty()) {
                        store.musicCommand(channelId, c)
                        command = ""
                    }
                },
                enabled = command.trim().isNotEmpty(),
                modifier = Modifier
                    .size(44.dp)
                    .clip(CircleShape)
                    .background(if (command.trim().isNotEmpty()) SiowColors.Accent else SiowColors.Surface3),
            ) {
                Icon(
                    Icons.AutoMirrored.Filled.Send,
                    contentDescription = tr("send"),
                    tint = if (command.trim().isNotEmpty()) SiowColors.AccentInk else SiowColors.Muted,
                    modifier = Modifier.size(19.dp),
                )
            }
        }
        Text(
            tr("music.command_hint"),
            style = MaterialTheme.typography.labelSmall,
            color = SiowColors.Muted,
            modifier = Modifier.padding(horizontal = 2.dp),
        )
        Spacer(Modifier.height(4.dp))
    }
}

@Composable
private fun MusicTransport(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    enabled: Boolean,
    highlighted: Boolean = false,
    onClick: () -> Unit,
) {
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
        IconButton(
            onClick = onClick,
            enabled = enabled,
            modifier = Modifier
                .size(42.dp)
                .clip(CircleShape)
                .background(
                    when {
                        highlighted && enabled -> SiowColors.Accent.copy(alpha = 0.25f)
                        else -> Color.Transparent
                    }
                ),
        ) {
            Icon(
                icon,
                contentDescription = label,
                tint = when {
                    !enabled -> SiowColors.Muted.copy(alpha = 0.45f)
                    highlighted -> SiowColors.Accent
                    else -> SiowColors.Text
                },
                modifier = Modifier.size(21.dp),
            )
        }
        Text(
            label,
            style = MaterialTheme.typography.labelSmall,
            color = if (enabled) SiowColors.Muted else SiowColors.Muted.copy(alpha = 0.5f),
            maxLines = 1,
            fontSize = 9.sp,
        )
    }
}

@Composable
private fun MusicResultRow(result: MusicSearchResult, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(30.dp)
                .clip(CircleShape)
                .background(SiowColors.Surface2),
            contentAlignment = Alignment.Center,
        ) {
            Text("${result.index}", style = MaterialTheme.typography.labelMedium, color = SiowColors.Accent2, fontWeight = FontWeight.Bold)
        }
        Column(Modifier.weight(1f)) {
            Text(
                result.title.ifBlank { "-" },
                style = MaterialTheme.typography.titleSmall,
                color = SiowColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                Text(
                    result.artist.ifBlank { "-" },
                    style = MaterialTheme.typography.bodySmall,
                    color = SiowColors.Muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                val d = result.durationMs ?: 0L
                if (d > 0) Text("· " + Fmt.duration(d), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted, maxLines = 1)
                if (result.isRadio) Pill(tr("music.radio"), SiowColors.Accent2)
                if (!result.playable) Pill(tr("music.status_error"), SiowColors.Danger)
            }
        }
        Icon(Icons.Default.PlayArrow, contentDescription = tr("music.play_result"), tint = SiowColors.Accent2, modifier = Modifier.size(22.dp))
    }
}
