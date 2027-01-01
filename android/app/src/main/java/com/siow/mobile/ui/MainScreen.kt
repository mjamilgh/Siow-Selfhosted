package com.siow.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.automirrored.outlined.Chat
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CallEnd
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.HeadsetMic
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.VolumeOff
import androidx.compose.material.icons.outlined.GraphicEq
import androidx.compose.material.icons.outlined.People
import androidx.compose.material.icons.outlined.PersonOutline
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.siow.mobile.data.AppState
import com.siow.mobile.data.Channel as SiowChannel
import com.siow.mobile.data.ConnStatus
import com.siow.mobile.data.Store
import com.siow.mobile.data.ToastKind
import com.siow.mobile.voice.VoiceUiState
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val TAB_CHATS = "chats"
private const val TAB_FRIENDS = "friends"
private const val TAB_VOICE = "voice"
private const val TAB_ME = "me"

private fun routeDepth(route: String): Int = if (route.contains(':')) 1 else 0

@Composable
fun MainScreen(
    store: Store,
    state: AppState,
    onJoinVoice: (String) -> Unit,
    onRequestNotifPermission: (Boolean) -> Unit,
    pendingOpenChannel: String?,
    pendingOpenDm: String?,
    onPendingOpenConsumed: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var tab by rememberSaveable { mutableStateOf(TAB_CHATS) }
    var voiceChannelId by rememberSaveable { mutableStateOf<String?>(null) }
    var profileUserId by rememberSaveable { mutableStateOf<String?>(null) }
    var showCreateChannel by rememberSaveable { mutableStateOf(false) }

    val voiceUi by store.voice.ui.collectAsState()

    // One-time notification permission prompt (API 33+) shortly after reaching the main UI.
    LaunchedEffect(Unit) {
        delay(1200)
        onRequestNotifPermission(false)
    }

    // Notification deep links (tap on a message / DM notification).
    LaunchedEffect(pendingOpenChannel, state.channels) {
        val id = pendingOpenChannel ?: return@LaunchedEffect
        val ch = state.channels.firstOrNull { it.id == id } ?: return@LaunchedEffect
        profileUserId = null
        if (ch.isText) {
            store.setViewingChannel(id)
            tab = TAB_CHATS
        } else {
            voiceChannelId = id
            tab = TAB_VOICE
            store.musicQuery(id)
        }
        onPendingOpenConsumed()
    }
    LaunchedEffect(pendingOpenDm, state.dms) {
        val id = pendingOpenDm ?: return@LaunchedEffect
        if (state.dms.none { it.id == id }) return@LaunchedEffect
        profileUserId = null
        store.setViewingDm(id)
        tab = TAB_FRIENDS
        onPendingOpenConsumed()
    }

    // Safety net: drop stale viewing ids if the target disappeared (deleted channel / removed DM).
    LaunchedEffect(state.viewingChannelId, state.channels, state.connection.everConnected) {
        val v = state.viewingChannelId ?: return@LaunchedEffect
        if (state.connection.everConnected && state.channels.none { it.id == v && it.isText }) store.clearViewingChannel(v)
    }
    LaunchedEffect(state.viewingDmId, state.dms, state.connection.everConnected) {
        val v = state.viewingDmId ?: return@LaunchedEffect
        if (state.connection.everConnected && state.dms.none { it.id == v }) store.clearViewingDm(v)
    }
    LaunchedEffect(voiceChannelId, state.channels, state.connection.everConnected) {
        val v = voiceChannelId ?: return@LaunchedEffect
        if (state.connection.everConnected && state.channels.none { it.id == v && it.isVoice }) voiceChannelId = null
    }

    val viewingChannel = state.viewingChannelId?.let { id -> state.channels.firstOrNull { it.id == id && it.isText } }
    val viewingDm = state.viewingDmId?.let { id -> state.dms.firstOrNull { it.id == id } }
    val viewedVoiceId = voiceChannelId?.takeIf { id -> state.channels.any { it.id == id && it.isVoice } }

    fun selectTab(target: String) {
        if (target == tab) {
            // Re-tapping the current tab pops back to its root screen.
            when (target) {
                TAB_CHATS -> viewingChannel?.let { store.clearViewingChannel(it.id) }
                TAB_FRIENDS -> viewingDm?.let { store.clearViewingDm(it.id) }
                TAB_VOICE -> voiceChannelId = null
            }
        } else {
            tab = target
        }
    }

    val canBack = profileUserId != null || tab != TAB_CHATS || viewingChannel != null || viewingDm != null || viewedVoiceId != null
    BackHandler(enabled = canBack) {
        when {
            profileUserId != null -> profileUserId = null
            tab == TAB_CHATS && viewingChannel != null -> store.clearViewingChannel(viewingChannel.id)
            tab == TAB_FRIENDS && viewingDm != null -> store.clearViewingDm(viewingDm.id)
            tab == TAB_VOICE && viewedVoiceId != null -> voiceChannelId = null
            tab != TAB_CHATS -> tab = TAB_CHATS
            else -> Unit
        }
    }

    val activeVoiceChannelId = voiceUi.desiredChannelId ?: voiceUi.roomChannelId?.takeIf { voiceUi.joined || voiceUi.joining }
    val inCall = voiceUi.desiredChannelId != null || voiceUi.joining || voiceUi.joined
    val viewingActiveCall = tab == TAB_VOICE && viewedVoiceId != null && viewedVoiceId == activeVoiceChannelId
    val showMiniBar = inCall && !viewingActiveCall

    val chatsUnread = state.channels.filter { it.isText }.sumOf { state.unread[it.id] ?: 0L }
    val chatsMentions = state.channels.filter { it.isText }.sumOf { state.unreadInfo[it.id]?.mentions ?: 0L }
    val friendsUnread = state.dms.sumOf { it.unread } + state.friends.incoming.size

    val routeKey = when (tab) {
        TAB_CHATS -> viewingChannel?.let { "chat:${it.id}" } ?: "chats"
        TAB_FRIENDS -> viewingDm?.let { "dm:${it.id}" } ?: "friends"
        TAB_VOICE -> viewedVoiceId?.let { "voice:$it" } ?: "voice"
        else -> "me"
    }
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl

    BoxWithConstraints(Modifier.fillMaxSize().background(SiowColors.Bg)) {
        val expanded = maxWidth >= 840.dp
        Row(
            modifier = Modifier
                .fillMaxSize()
                // Landscape navigation bars sit on a side edge; inset the whole shell so
                // the rail keeps its full width and content never runs under the nav buttons.
                .windowInsetsPadding(
                    WindowInsets.navigationBars.only(WindowInsetsSides.Start + WindowInsetsSides.End),
                ),
        ) {
            if (expanded) {
                SiowSideRail(
                    state = state,
                    selected = tab,
                    chatsBadge = chatsUnread,
                    chatsMention = chatsMentions > 0,
                    friendsBadge = friendsUnread,
                    voiceActive = inCall,
                    onSelect = { selectTab(it) },
                )
            }
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight()
                    // In expanded mode there is no bottom bar, so the pane owns the bottom inset.
                    .then(
                        if (expanded) {
                            Modifier.windowInsetsPadding(WindowInsets.systemBars.only(WindowInsetsSides.Bottom))
                        } else {
                            Modifier
                        },
                    ),
            ) {
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    AnimatedContent(
                        targetState = routeKey,
                        transitionSpec = {
                            val d0 = routeDepth(initialState)
                            val d1 = routeDepth(targetState)
                            if (d0 == d1) {
                                fadeIn(tween(210)) togetherWith fadeOut(tween(140))
                            } else {
                                val s = if (rtl) -1 else 1
                                val push = d1 > d0
                                val inSign = if (push) s else -s
                                (fadeIn(tween(200)) + slideInHorizontally(tween(260)) { inSign * it / 8 }) togetherWith
                                    (fadeOut(tween(150)) + slideOutHorizontally(tween(230)) { -inSign * it / 12 })
                            }
                        },
                        label = "route",
                    ) { route ->
                        when {
                            route == "chats" -> ChatsHome(
                                store = store,
                                state = state,
                                voiceUi = voiceUi,
                                onOpenChannel = { ch -> store.setViewingChannel(ch.id) },
                                onOpenVoiceChannel = { ch ->
                                    voiceChannelId = ch.id
                                    tab = TAB_VOICE
                                    store.musicQuery(ch.id)
                                },
                                onCreateChannel = { showCreateChannel = true },
                                onOpenMe = { selectTab(TAB_ME) },
                            )
                            route.startsWith("chat:") -> {
                                val id = route.removePrefix("chat:")
                                val ch = state.channels.firstOrNull { it.id == id && it.isText }
                                if (ch != null) {
                                    ChatScreen(
                                        store = store,
                                        state = state,
                                        channel = ch,
                                        onBack = { store.clearViewingChannel(ch.id) },
                                        onOpenProfile = { profileUserId = it },
                                    )
                                }
                            }
                            route == "friends" -> FriendsScreen(
                                store = store,
                                state = state,
                                onOpenDm = { id -> store.setViewingDm(id) },
                                onOpenProfile = { profileUserId = it },
                            )
                            route.startsWith("dm:") -> {
                                val id = route.removePrefix("dm:")
                                val conv = state.dms.firstOrNull { it.id == id }
                                if (conv != null) {
                                    DmChatScreen(
                                        store = store,
                                        state = state,
                                        conversation = conv,
                                        onBack = { store.clearViewingDm(conv.id) },
                                        onOpenProfile = { profileUserId = it },
                                    )
                                }
                            }
                            route == "voice" -> VoiceHome(
                                store = store,
                                state = state,
                                voiceUi = voiceUi,
                                onOpenRoom = { ch ->
                                    voiceChannelId = ch.id
                                    store.musicQuery(ch.id)
                                },
                            )
                            route.startsWith("voice:") -> {
                                val id = route.removePrefix("voice:")
                                val vch = state.channels.firstOrNull { it.id == id && it.isVoice }
                                if (vch != null) {
                                    VoiceRoomScreen(
                                        store = store,
                                        state = state,
                                        voiceUi = voiceUi,
                                        channel = vch,
                                        onBack = { voiceChannelId = null },
                                        onJoin = { onJoinVoice(vch.id) },
                                        onOpenProfile = { profileUserId = it },
                                        onReturnToCall = {
                                            activeVoiceChannelId?.let { activeId ->
                                                voiceChannelId = activeId
                                                store.musicQuery(activeId)
                                            }
                                        },
                                    )
                                }
                            }
                            else -> ProfileScreen(
                                store = store,
                                state = state,
                                voiceUi = voiceUi,
                                onRequestNotifPermission = { onRequestNotifPermission(true) },
                            )
                        }
                    }
                }
                ConnectionBanner(state, onRetry = { store.reconnectNow() })
                if (showMiniBar) {
                    val vch = state.channels.firstOrNull { it.id == activeVoiceChannelId }
                    MiniVoiceBar(
                        channelName = vch?.name ?: "",
                        voiceUi = voiceUi,
                        online = state.connection.status == ConnStatus.ONLINE,
                        onReturn = {
                            if (activeVoiceChannelId != null) {
                                voiceChannelId = activeVoiceChannelId
                                tab = TAB_VOICE
                                store.musicQuery(activeVoiceChannelId)
                            }
                        },
                        onMute = { store.voice.toggleMute() },
                        onDeafen = { store.voice.toggleDeafen() },
                        onLeave = { store.leaveVoice() },
                    )
                }
                if (!expanded) {
                    SiowBottomBar(
                        selected = tab,
                        chatsBadge = chatsUnread,
                        chatsMention = chatsMentions > 0,
                        friendsBadge = friendsUnread,
                        voiceActive = inCall,
                        onSelect = { selectTab(it) },
                    )
                }
            }
        }
    }

    if (showCreateChannel) {
        CreateChannelDialog(
            store = store,
            onDismiss = { showCreateChannel = false },
            onCreated = { ch ->
                showCreateChannel = false
                if (ch.isText) {
                    store.setViewingChannel(ch.id)
                    tab = TAB_CHATS
                } else {
                    voiceChannelId = ch.id
                    tab = TAB_VOICE
                }
            },
        )
    }

    val uid = profileUserId
    if (uid != null) {
        SiowSheet(title = tr("profile.title"), onDismiss = { profileUserId = null }) {
            ProfileSheetContent(
                store = store,
                state = state,
                userId = uid,
                onOpenVoiceChannel = { cid ->
                    if (state.channels.any { it.id == cid && it.isVoice }) {
                        profileUserId = null
                        voiceChannelId = cid
                        tab = TAB_VOICE
                        store.musicQuery(cid)
                    }
                },
                onMessage = { targetId ->
                    scope.launch {
                        val convId = store.openDmWithUser(targetId)
                        if (convId != null) {
                            profileUserId = null
                            store.setViewingDm(convId)
                            tab = TAB_FRIENDS
                        }
                    }
                },
                onClose = { profileUserId = null },
            )
        }
    }
}

// ------------------------------------------------------------------ navigation shell

private data class NavSpec(
    val key: String,
    val labelKey: String,
    val icon: ImageVector,
    val iconIdle: ImageVector,
)

private val NAV_ITEMS = listOf(
    NavSpec(TAB_CHATS, "tab.chats", Icons.AutoMirrored.Filled.Chat, Icons.AutoMirrored.Outlined.Chat),
    NavSpec(TAB_FRIENDS, "tab.friends", Icons.Default.People, Icons.Outlined.People),
    NavSpec(TAB_VOICE, "tab.voice", Icons.Default.GraphicEq, Icons.Outlined.GraphicEq),
    NavSpec(TAB_ME, "tab.me", Icons.Default.Person, Icons.Outlined.PersonOutline),
)

@Composable
private fun SiowBottomBar(
    selected: String,
    chatsBadge: Long,
    chatsMention: Boolean,
    friendsBadge: Long,
    voiceActive: Boolean,
    onSelect: (String) -> Unit,
) {
    Surface(color = SiowColors.Surface, contentColor = SiowColors.Text) {
        Column {
            HorizontalDivider(color = SiowColors.OutlineSoft, thickness = 1.dp)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                for (item in NAV_ITEMS) {
                    NavCell(
                        item = item,
                        selected = selected == item.key,
                        badge = when (item.key) {
                            TAB_CHATS -> chatsBadge
                            TAB_FRIENDS -> friendsBadge
                            else -> 0L
                        },
                        badgeMention = item.key == TAB_CHATS && chatsMention,
                        badgeAccent2 = item.key == TAB_FRIENDS,
                        liveDot = item.key == TAB_VOICE && voiceActive,
                        modifier = Modifier.weight(1f),
                        onClick = { onSelect(item.key) },
                    )
                }
            }
        }
    }
}

@Composable
private fun SiowSideRail(
    state: AppState,
    selected: String,
    chatsBadge: Long,
    chatsMention: Boolean,
    friendsBadge: Long,
    voiceActive: Boolean,
    onSelect: (String) -> Unit,
) {
    Surface(
        color = SiowColors.Surface,
        contentColor = SiowColors.Text,
        modifier = Modifier.fillMaxHeight().width(88.dp),
    ) {
        Row(Modifier.fillMaxHeight()) {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxHeight()
                    // Side navigation-bar insets are handled by the shell Row; the rail only
                    // absorbs the status bar and bottom system bar so it stays full-width.
                    .windowInsetsPadding(
                        WindowInsets.systemBars.only(WindowInsetsSides.Top + WindowInsetsSides.Bottom),
                    )
                    .padding(vertical = 12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(Modifier.padding(bottom = 10.dp)) {
                    SiowBrandMark(size = 42.dp, corner = 14.dp)
                }
                for (item in NAV_ITEMS) {
                    NavCell(
                        item = item,
                        selected = selected == item.key,
                        badge = when (item.key) {
                            TAB_CHATS -> chatsBadge
                            TAB_FRIENDS -> friendsBadge
                            else -> 0L
                        },
                        badgeMention = item.key == TAB_CHATS && chatsMention,
                        badgeAccent2 = item.key == TAB_FRIENDS,
                        liveDot = item.key == TAB_VOICE && voiceActive,
                        modifier = Modifier.fillMaxWidth(),
                        onClick = { onSelect(item.key) },
                    )
                }
                Spacer(Modifier.weight(1f))
                state.me?.let { me ->
                    Box(
                        modifier = Modifier
                            .size(48.dp)
                            .clip(CircleShape)
                            .selectable(selected = selected == TAB_ME, role = Role.Tab) { onSelect(TAB_ME) },
                        contentAlignment = Alignment.Center,
                    ) {
                        SiowAvatar(
                            initials = me.brief.initials,
                            colorHex = me.avatarColor,
                            accentHex = me.accentColor,
                            avatarUrl = me.avatarUrl,
                            size = 38.dp,
                        )
                    }
                }
            }
            Box(Modifier.width(1.dp).fillMaxHeight().background(SiowColors.OutlineSoft))
        }
    }
}

@Composable
private fun NavCell(
    item: NavSpec,
    selected: Boolean,
    badge: Long,
    badgeMention: Boolean,
    badgeAccent2: Boolean,
    liveDot: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val tint by animateColorAsState(
        targetValue = if (selected) SiowColors.Accent else SiowColors.Muted,
        animationSpec = tween(180),
        label = "navTint",
    )
    val labelColor by animateColorAsState(
        targetValue = if (selected) SiowColors.Text else SiowColors.Muted,
        animationSpec = tween(180),
        label = "navLabel",
    )
    val shape = RoundedCornerShape(14.dp)
    Column(
        modifier = modifier
            .heightIn(min = 56.dp)
            .clip(shape)
            .selectable(selected = selected, role = Role.Tab, onClick = onClick)
            .padding(horizontal = 4.dp, vertical = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        NavIcon(
            item = item,
            selected = selected,
            tint = tint,
            badge = badge,
            badgeMention = badgeMention,
            badgeAccent2 = badgeAccent2,
            liveDot = liveDot,
        )
        Text(
            text = tr(item.labelKey),
            style = MaterialTheme.typography.labelSmall,
            color = labelColor,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun NavIcon(
    item: NavSpec,
    selected: Boolean,
    tint: Color,
    badge: Long,
    badgeMention: Boolean,
    badgeAccent2: Boolean,
    liveDot: Boolean,
) {
    val pill = RoundedCornerShape(50)
    Box(contentAlignment = Alignment.Center) {
        Box(
            modifier = Modifier
                .width(48.dp)
                .height(28.dp)
                .clip(pill)
                .background(if (selected) SiowColors.AccentSoft else Color.Transparent)
                .then(
                    if (selected) Modifier.border(1.dp, SiowColors.Accent.copy(alpha = 0.26f), pill)
                    else Modifier
                ),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = if (selected) item.icon else item.iconIdle,
                contentDescription = tr(item.labelKey),
                tint = tint,
                modifier = Modifier.size(21.dp),
            )
        }
        if (badge > 0) {
            Box(Modifier.align(Alignment.TopEnd).padding(top = 0.dp, end = 3.dp)) {
                UnreadBadge(
                    count = badge,
                    mention = badgeMention || badgeAccent2,
                )
            }
        } else if (liveDot) {
            Box(
                Modifier
                    .align(Alignment.TopEnd)
                    .padding(top = 3.dp, end = 9.dp)
                    .size(9.dp)
                    .clip(CircleShape)
                    .background(SiowColors.Surface)
                    .padding(1.5.dp)
                    .clip(CircleShape)
                    .background(SiowColors.Success)
            )
        }
    }
}

// ------------------------------------------------------------------ connection banner + mini call bar

@Composable
fun ConnectionBanner(state: AppState, onRetry: () -> Unit) {
    val conn = state.connection
    if (conn.status != ConnStatus.RECONNECTING && conn.status != ConnStatus.STOPPED) return
    val stopped = conn.status == ConnStatus.STOPPED
    Surface(
        color = Color(0xFF211808),
        contentColor = SiowColors.Warning,
    ) {
        Column {
            HorizontalDivider(color = SiowColors.Warning.copy(alpha = 0.22f), thickness = 1.dp)
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (stopped) {
                    Icon(Icons.Default.ErrorOutline, contentDescription = null, tint = SiowColors.Warning, modifier = Modifier.size(18.dp))
                } else {
                    CircularProgressIndicator(color = SiowColors.Warning, strokeWidth = 2.dp, modifier = Modifier.size(17.dp))
                }
                Column(Modifier.weight(1f)) {
                    Text(
                        text = if (stopped) tr("connect.waiting_server") else tr("reconnecting"),
                        style = MaterialTheme.typography.labelMedium,
                        color = Color(0xFFFFE2B8),
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (!stopped && conn.attempt > 0) {
                        Text(
                            text = tr("me.diag_attempt") + ": " + conn.attempt,
                            style = MaterialTheme.typography.labelSmall,
                            color = Color(0xFFD9B685),
                            maxLines = 1,
                        )
                    }
                }
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = SiowColors.Warning.copy(alpha = 0.16f),
                    border = BorderStroke(1.dp, SiowColors.Warning.copy(alpha = 0.3f)),
                    modifier = Modifier
                        .heightIn(min = 40.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .clickable(onClick = onRetry),
                ) {
                    Box(Modifier.padding(horizontal = 14.dp, vertical = 9.dp), contentAlignment = Alignment.Center) {
                        Text(
                            tr("connect.retry_now"),
                            color = SiowColors.Warning,
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
fun MiniVoiceBar(
    channelName: String,
    voiceUi: VoiceUiState,
    online: Boolean,
    onReturn: () -> Unit,
    onMute: () -> Unit,
    onDeafen: () -> Unit,
    onLeave: () -> Unit,
) {
    val connected = voiceUi.joined
    val statusText = when {
        connected -> tr("voice.connected")
        !online -> tr("voice.reconnecting")
        else -> tr("voice.joining")
    }
    val accent = if (connected) SiowColors.Success else SiowColors.Warning
    Box(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp)) {
        Surface(
            shape = RoundedCornerShape(22.dp),
            color = SiowColors.Surface2,
            contentColor = SiowColors.Text,
            border = BorderStroke(1.dp, accent.copy(alpha = 0.35f)),
            shadowElevation = 6.dp,
            tonalElevation = 0.dp,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(onClick = onReturn)
                    .padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .clip(RoundedCornerShape(14.dp))
                        .background(accent.copy(alpha = 0.16f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (connected) Icons.Default.GraphicEq else Icons.Default.HeadsetMic,
                        contentDescription = null,
                        tint = accent,
                        modifier = Modifier.size(20.dp),
                    )
                }
                Column(Modifier.weight(1f)) {
                    Text(
                        text = if (channelName.isNotBlank()) tr("voice.active_room", "channel" to "#$channelName") else tr("voice.room"),
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = statusText,
                        style = MaterialTheme.typography.labelSmall,
                        color = accent,
                        maxLines = 1,
                    )
                }
                MiniCallButton(
                    icon = if (voiceUi.muted) Icons.Default.MicOff else Icons.Default.Mic,
                    contentDescription = if (voiceUi.muted) tr("voice.unmute") else tr("voice.mute"),
                    tint = if (voiceUi.muted) SiowColors.Danger else SiowColors.Text,
                    background = if (voiceUi.muted) SiowColors.Danger.copy(alpha = 0.14f) else SiowColors.Surface3,
                    onClick = onMute,
                )
                MiniCallButton(
                    icon = if (voiceUi.deafened) Icons.Default.VolumeOff else Icons.AutoMirrored.Filled.VolumeUp,
                    contentDescription = if (voiceUi.deafened) tr("voice.undeafen") else tr("voice.deafen"),
                    tint = if (voiceUi.deafened) SiowColors.Danger else SiowColors.Text,
                    background = if (voiceUi.deafened) SiowColors.Danger.copy(alpha = 0.14f) else SiowColors.Surface3,
                    onClick = onDeafen,
                )
                MiniCallButton(
                    icon = Icons.Default.CallEnd,
                    contentDescription = tr("voice.leave_call"),
                    tint = SiowColors.OnDanger,
                    background = SiowColors.DangerSolid,
                    onClick = onLeave,
                )
            }
        }
    }
}

@Composable
private fun MiniCallButton(
    icon: ImageVector,
    contentDescription: String,
    tint: Color,
    background: Color,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(44.dp)
            .clip(CircleShape)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Box(
            Modifier.size(34.dp).clip(CircleShape).background(background),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = contentDescription, tint = tint, modifier = Modifier.size(18.dp))
        }
    }
}

// ------------------------------------------------------------------ chats home

@Composable
private fun ChatsHome(
    store: Store,
    state: AppState,
    voiceUi: VoiceUiState,
    onOpenChannel: (SiowChannel) -> Unit,
    onOpenVoiceChannel: (SiowChannel) -> Unit,
    onCreateChannel: () -> Unit,
    onOpenMe: () -> Unit,
) {
    val textChannels = state.channels.filter { it.isText }.sortedBy { it.position }
    val voiceChannels = state.channels.filter { it.isVoice }.sortedBy { it.position }
    val canManage = store.canManageChannels()
    val me = state.me
    val chatsUnread = textChannels.sumOf { state.unread[it.id] ?: 0L }
    val onlineCount = state.users.count { it.online } + if (me != null) 1 else 0
    val liveVoiceCount = state.channels.count { ch ->
        ch.isVoice && (
            (voiceUi.joined && (voiceUi.roomChannelId == ch.id || voiceUi.desiredChannelId == ch.id)) ||
                (state.voiceRoom.channelId == ch.id && state.voiceRoom.members.isNotEmpty())
            )
    }

    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        // ------------------------------------------------------------ header
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 12.dp, top = 8.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            SiowBrandMark(size = 42.dp, corner = 14.dp)
            Spacer(Modifier.width(11.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    "Siow",
                    style = MaterialTheme.typography.titleLarge,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Spacer(Modifier.height(3.dp))
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    ConnectionPill(state)
                    val members = state.server?.userCount ?: state.users.size
                    if (members > 0) {
                        Text(
                            tr("chats.server_members", "n" to members),
                            style = MaterialTheme.typography.labelMedium,
                            color = SiowColors.Muted,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
            if (canManage || me != null) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (canManage) {
                        SiowIconButton(
                            icon = Icons.Default.Add,
                            contentDescription = tr("chats.create_channel"),
                            onClick = onCreateChannel,
                            tint = SiowColors.Accent,
                            background = SiowColors.AccentSoft,
                            borderColor = SiowColors.Accent.copy(alpha = 0.24f),
                        )
                    }
                    if (me != null) {
                        Box(
                            modifier = Modifier
                                .size(48.dp)
                                .clip(CircleShape)
                                .clickable(onClick = onOpenMe),
                            contentAlignment = Alignment.Center,
                        ) {
                            SiowAvatar(
                                initials = me.brief.initials,
                                colorHex = me.avatarColor,
                                accentHex = me.accentColor,
                                avatarUrl = me.avatarUrl,
                                size = 40.dp,
                            )
                        }
                    }
                }
            }
        }

        if (state.channels.isEmpty()) {
            Column(Modifier.fillMaxSize(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
                if (!state.connection.everConnected) {
                    LoadingState(tr("connecting"))
                } else {
                    EmptyState(
                        icon = Icons.Default.Forum,
                        title = tr("chats.empty"),
                        body = tr("chat.empty_body"),
                        actionLabel = if (canManage) tr("chats.create_channel") else null,
                        onAction = if (canManage) onCreateChannel else null,
                    )
                }
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(bottom = 24.dp),
            ) {
                // Server pulse — real, live counters only.
                item(key = "pulse") {
                    ServerPulseStrip(
                        chatsUnread = chatsUnread,
                        onlineCount = onlineCount,
                        liveVoiceCount = liveVoiceCount,
                        modifier = Modifier.padding(horizontal = 16.dp),
                    )
                }

                item(key = "hdr_tc") {
                    SectionTitle(
                        text = tr("chats.text_channels"),
                        modifier = Modifier.padding(horizontal = 16.dp),
                        trailing = {
                            Text(
                                text = textChannels.size.toString(),
                                style = MaterialTheme.typography.labelSmall,
                                color = SiowColors.Muted,
                            )
                        },
                    )
                }
                if (textChannels.isEmpty()) {
                    item(key = "no_tc") {
                        Text(
                            tr("chats.no_text"),
                            style = MaterialTheme.typography.bodyMedium,
                            color = SiowColors.Muted,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                        )
                    }
                } else {
                    item(key = "tc_list") {
                        ChannelGroup(Modifier.padding(horizontal = 16.dp)) {
                            textChannels.forEachIndexed { idx, ch ->
                                val unread = state.unread[ch.id] ?: 0L
                                val info = state.unreadInfo[ch.id]
                                val mentions = info?.mentions ?: 0L
                                val typing = state.typing[ch.id].orEmpty()
                                ChannelRow(
                                    channel = ch,
                                    subtitle = when {
                                        typing.isNotEmpty() -> typingText(typing)
                                        !ch.topic.isNullOrBlank() -> ch.topic
                                        info != null && unread > 0 && info.lastReadMessageId > 0 -> tr("chat.new_messages", "n" to unread)
                                        else -> null
                                    },
                                    subtitleAccent = typing.isNotEmpty(),
                                    unread = unread,
                                    mention = mentions > 0,
                                    onClick = { onOpenChannel(ch) },
                                )
                                if (idx != textChannels.lastIndex) ChannelRowDivider()
                            }
                        }
                    }
                }

                item(key = "hdr_vc") {
                    SectionTitle(
                        text = tr("chats.voice_channels"),
                        modifier = Modifier.padding(horizontal = 16.dp),
                        trailing = {
                            Text(
                                voiceChannels.size.toString(),
                                style = MaterialTheme.typography.labelSmall,
                                color = SiowColors.Muted,
                            )
                        },
                    )
                }
                if (voiceChannels.isEmpty()) {
                    item(key = "no_vc") {
                        Text(
                            tr("chats.no_voice"),
                            style = MaterialTheme.typography.bodyMedium,
                            color = SiowColors.Muted,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                        )
                    }
                } else {
                    item(key = "vc_list") {
                        ChannelGroup(Modifier.padding(horizontal = 16.dp)) {
                            voiceChannels.forEachIndexed { idx, ch ->
                                val snapshotHere = state.voiceRoom.channelId == ch.id
                                val members = when {
                                    voiceUi.roomChannelId == ch.id && voiceUi.members.isNotEmpty() -> voiceUi.members
                                    snapshotHere -> state.voiceRoom.members
                                    else -> emptyList()
                                }
                                // Never label a room "connected" until WebRTC has actually joined this channel.
                                val joinedHere = voiceUi.joined && voiceUi.desiredChannelId == ch.id
                                val joiningHere = !joinedHere && voiceUi.desiredChannelId == ch.id
                                ChannelRow(
                                    channel = ch,
                                    subtitle = when {
                                        joinedHere -> tr("voice.connected")
                                        joiningHere -> tr("voice.joining")
                                        members.isNotEmpty() -> members.take(3).joinToString(", ") { it.user.displayName.ifBlank { it.user.username } } +
                                            if (members.size > 3) " +${members.size - 3}" else ""
                                        else -> null
                                    },
                                    subtitleAccent = false,
                                    liveCount = members.size,
                                    joinedHere = joinedHere,
                                    joiningHere = joiningHere,
                                    onClick = { onOpenVoiceChannel(ch) },
                                )
                                if (idx != voiceChannels.lastIndex) ChannelRowDivider()
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ServerPulseStrip(
    chatsUnread: Long,
    onlineCount: Int,
    liveVoiceCount: Int,
    modifier: Modifier = Modifier,
) {
    Surface(
        shape = RoundedCornerShape(18.dp),
        color = SiowColors.Surface,
        border = BorderStroke(1.dp, SiowColors.OutlineSoft),
        tonalElevation = 0.dp,
        modifier = modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PulseCell(
                icon = Icons.AutoMirrored.Filled.Chat,
                value = if (chatsUnread > 99) "99+" else chatsUnread.toString(),
                label = tr("chats.unread"),
                tint = SiowColors.Accent2,
                modifier = Modifier.weight(1f),
            )
            PulseDivider()
            PulseCell(
                icon = Icons.Default.People,
                value = onlineCount.toString(),
                label = tr("online"),
                tint = SiowColors.Success,
                modifier = Modifier.weight(1f),
            )
            PulseDivider()
            PulseCell(
                icon = Icons.Default.GraphicEq,
                value = liveVoiceCount.toString(),
                label = tr("tab.voice"),
                tint = SiowColors.Accent,
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun PulseDivider() {
    Box(
        Modifier
            .width(1.dp)
            .height(26.dp)
            .background(SiowColors.OutlineSoft)
    )
}

@Composable
private fun PulseCell(
    icon: ImageVector,
    value: String,
    label: String,
    tint: Color,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.padding(horizontal = 12.dp, vertical = 9.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(15.dp))
            Text(
                text = value,
                style = MaterialTheme.typography.titleMedium.copy(fontSize = 16.sp, lineHeight = 20.sp),
                color = SiowColors.Text,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.height(1.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = SiowColors.Muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun ChannelGroup(
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val shape = RoundedCornerShape(18.dp)
    Surface(
        shape = shape,
        color = SiowColors.Surface,
        border = BorderStroke(1.dp, SiowColors.OutlineSoft),
        tonalElevation = 0.dp,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(Modifier.clip(shape), content = content)
    }
}

@Composable
private fun ChannelRowDivider() {
    HorizontalDivider(
        color = SiowColors.OutlineSoft,
        thickness = 1.dp,
        modifier = Modifier.padding(start = 71.dp, end = 12.dp),
    )
}

@Composable
private fun ChannelRow(
    channel: SiowChannel,
    subtitle: String?,
    subtitleAccent: Boolean = false,
    unread: Long = 0L,
    mention: Boolean = false,
    liveCount: Int = 0,
    joinedHere: Boolean = false,
    joiningHere: Boolean = false,
    onClick: () -> Unit,
) {
    val rowBg = when {
        joinedHere -> SiowColors.Success.copy(alpha = 0.07f)
        joiningHere -> SiowColors.Warning.copy(alpha = 0.05f)
        else -> Color.Transparent
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(rowBg)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Unread rail at the inline-start edge; always reserved so rows never shift.
        Box(
            Modifier
                .width(3.dp)
                .height(26.dp)
                .clip(RoundedCornerShape(2.dp))
                .background(
                    when {
                        unread <= 0 -> Color.Transparent
                        mention -> SiowColors.Danger
                        else -> SiowColors.Accent
                    }
                )
        )
        val tileBg = when {
            joinedHere -> SiowColors.Success.copy(alpha = 0.16f)
            joiningHere -> SiowColors.Warning.copy(alpha = 0.14f)
            channel.isText -> SiowColors.Accent2.copy(alpha = 0.12f)
            else -> SiowColors.Accent.copy(alpha = 0.12f)
        }
        Box(
            modifier = Modifier
                .size(38.dp)
                .clip(RoundedCornerShape(12.dp))
                .background(tileBg),
            contentAlignment = Alignment.Center,
        ) {
            if (channel.isText) {
                Text("#", color = SiowColors.Accent2, fontWeight = FontWeight.Bold, fontSize = 18.sp)
            } else {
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
        }
        Column(Modifier.weight(1f)) {
            Text(
                text = channel.name,
                style = MaterialTheme.typography.titleMedium.copy(fontSize = 15.sp, lineHeight = 20.sp),
                color = SiowColors.Text,
                fontWeight = if (unread > 0 || joinedHere) FontWeight.Bold else FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Spacer(Modifier.height(1.dp))
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall.copy(lineHeight = 16.sp),
                    color = when {
                        joinedHere -> SiowColors.Success
                        joiningHere -> SiowColors.Warning
                        subtitleAccent -> SiowColors.Accent2
                        else -> SiowColors.Muted
                    },
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (liveCount > 0) {
            Pill(
                text = liveCount.toString(),
                color = if (joinedHere) SiowColors.Success else SiowColors.Accent,
                filled = joinedHere,
            )
        }
        if (unread > 0) UnreadBadge(unread, mention = mention)
        if (joinedHere) {
            Box(Modifier.size(8.dp).clip(CircleShape).background(SiowColors.Success))
        }
    }
}

@Composable
fun ConnectionPill(state: AppState) {
    val conn = state.connection
    val (color, text) = when (conn.status) {
        ConnStatus.ONLINE -> SiowColors.Success to tr("online")
        ConnStatus.CONNECTING -> SiowColors.Accent2 to tr("connecting")
        ConnStatus.RECONNECTING -> SiowColors.Warning to tr("reconnecting")
        ConnStatus.STOPPED -> SiowColors.Warning to tr("connect.retry_now")
    }
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .background(color.copy(alpha = 0.13f))
            .border(1.dp, color.copy(alpha = 0.2f), RoundedCornerShape(50))
            .padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Box(Modifier.size(6.dp).clip(CircleShape).background(color))
        Text(text, style = MaterialTheme.typography.labelSmall, color = color, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}

// ------------------------------------------------------------------ create channel dialog

@Composable
private fun CreateChannelDialog(
    store: Store,
    onDismiss: () -> Unit,
    onCreated: (SiowChannel) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var name by rememberSaveable { mutableStateOf("") }
    var topic by rememberSaveable { mutableStateOf("") }
    var kind by rememberSaveable { mutableStateOf("text") }
    var busy by rememberSaveable { mutableStateOf(false) }
    var error by rememberSaveable { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        containerColor = SiowColors.Surface,
        titleContentColor = SiowColors.Text,
        textContentColor = SiowColors.TextDim,
        shape = RoundedCornerShape(28.dp),
        title = {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    Modifier.size(38.dp).clip(RoundedCornerShape(12.dp)).background(SiowColors.AccentSoft),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Default.Add, contentDescription = null, tint = SiowColors.Accent, modifier = Modifier.size(20.dp))
                }
                Text(tr("chats.create_channel"), style = MaterialTheme.typography.titleLarge)
            }
        },
        text = {
            Column {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(SiowColors.Surface2, RoundedCornerShape(16.dp))
                        .padding(4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    SegmentButton(tr("chats.channel_kind_text"), kind == "text", Modifier.weight(1f)) { kind = "text" }
                    SegmentButton(tr("chats.channel_kind_voice"), kind == "voice", Modifier.weight(1f)) { kind = "voice" }
                }
                Spacer(Modifier.height(12.dp))
                SiowField(
                    value = name,
                    onValueChange = { name = it.take(48) },
                    label = tr("chats.channel_name"),
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (kind == "text") {
                    Spacer(Modifier.height(10.dp))
                    SiowField(
                        value = topic,
                        onValueChange = { topic = it.take(256) },
                        label = tr("chats.channel_topic"),
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                val err = error
                if (err != null) {
                    Spacer(Modifier.height(10.dp))
                    InlineError(err)
                }
            }
        },
        confirmButton = {
            Button(
                onClick = {
                    if (busy) return@Button
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            val ch = store.createChannel(name.trim(), kind, if (kind == "text") topic else null)
                            store.toast(ToastKind.OK, store.str("chats.channel_created"))
                            busy = false
                            onCreated(ch)
                        } catch (e: Throwable) {
                            busy = false
                            error = store.errorText(e)
                        }
                    }
                },
                enabled = !busy && name.trim().isNotEmpty(),
                shape = RoundedCornerShape(14.dp),
                contentPadding = PaddingValues(horizontal = 18.dp, vertical = 0.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = SiowColors.Accent,
                    contentColor = SiowColors.AccentInk,
                    disabledContainerColor = SiowColors.Surface2,
                    disabledContentColor = SiowColors.Muted,
                ),
                modifier = Modifier.height(48.dp),
            ) {
                if (busy) {
                    CircularProgressIndicator(color = SiowColors.AccentInk, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(8.dp))
                }
                Text(tr("chats.create"), fontWeight = FontWeight.SemiBold, maxLines = 1)
            }
        },
        dismissButton = {
            OutlinedButton(
                onClick = onDismiss,
                enabled = !busy,
                shape = RoundedCornerShape(14.dp),
                border = BorderStroke(1.dp, SiowColors.Outline),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 0.dp),
                modifier = Modifier.height(48.dp),
            ) {
                Text(tr("cancel"), color = SiowColors.TextDim, fontWeight = FontWeight.Medium, maxLines = 1)
            }
        },
    )
}
