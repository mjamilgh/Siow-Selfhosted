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
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.People
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.PersonAdd
import androidx.compose.material.icons.filled.PersonRemove
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.siow.mobile.data.AppState
import com.siow.mobile.data.BlockedUser
import com.siow.mobile.data.CustomEmoji
import com.siow.mobile.data.DmConversation
import com.siow.mobile.data.FriendEntry
import com.siow.mobile.data.FriendRequest
import com.siow.mobile.data.FriendsSnapshot
import com.siow.mobile.data.SocialUser
import com.siow.mobile.data.Store
import com.siow.mobile.data.ToastKind
import com.siow.mobile.data.UserBrief
import com.siow.mobile.data.UserLookup
import com.siow.mobile.util.Fmt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private const val FRIENDS_TAB_DMS = "dms"
private const val FRIENDS_TAB_FRIENDS = "friends"
private const val FRIENDS_TAB_REQUESTS = "requests"
private const val FRIENDS_TAB_BLOCKED = "blocked"

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FriendsScreen(
    store: Store,
    state: AppState,
    onOpenDm: (String) -> Unit,
    onOpenProfile: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val lang = LocalLang.current
    var refreshing by remember { mutableStateOf(false) }
    var tab by rememberSaveable { mutableStateOf(FRIENDS_TAB_DMS) }
    var showAdd by rememberSaveable { mutableStateOf(false) }
    var addName by rememberSaveable { mutableStateOf("") }
    var lookup by remember { mutableStateOf<UserLookup?>(null) }
    var lookupBusy by remember { mutableStateOf(false) }
    var lookupNote by remember { mutableStateOf<String?>(null) }
    var lookupIsError by remember { mutableStateOf(false) }
    var confirmRemove by remember { mutableStateOf<FriendEntry?>(null) }
    var confirmBlock by remember { mutableStateOf<SocialUser?>(null) }
    var openingDmFor by remember { mutableStateOf<String?>(null) }

    val users = remember(state.users, state.me) {
        state.users.associate { it.id to it.brief } + (state.me?.let { mapOf(it.id to it.brief) } ?: emptyMap())
    }
    val emojis = remember(state.emojis) { state.emojis.associateBy { it.id } }
    val today = tr("chat.today")
    val yesterday = tr("chat.yesterday")
    val youLabel = tr("you")
    val noPreview = tr("friends.no_preview")
    val deletedLabel = tr("chat.deleted_message")
    val typingLabel = tr("friends.typing")
    val unknownLabel = tr("profile.unknown")

    LaunchedEffect(Unit) {
        store.refreshFriends()
    }

    fun openDm(userId: String) {
        if (openingDmFor != null) return
        openingDmFor = userId
        scope.launch {
            val cid = store.openDmWithUser(userId)
            openingDmFor = null
            if (cid != null) onOpenDm(cid)
        }
    }

    fun runLookup() {
        val q = addName.trim()
        if (q.isEmpty() || lookupBusy) return
        lookupBusy = true
        lookupNote = null
        lookupIsError = false
        scope.launch {
            try {
                val res = store.lookupUser(q)
                lookup = res
                if (res == null) {
                    lookupIsError = false
                    lookupNote = store.str("friends.not_found")
                }
            } catch (e: Throwable) {
                lookupIsError = true
                lookupNote = store.errorText(e)
            }
            lookupBusy = false
        }
    }

    fun refreshLookupSoon(username: String) {
        scope.launch {
            delay(650)
            try {
                store.lookupUser(username)?.let { lookup = it }
            } catch (_: Throwable) {
            }
        }
    }

    val snapshot: FriendsSnapshot = state.friends
    val dms = remember(state.dms) {
        state.dms.sortedByDescending { parseIsoMillis(it.lastMessageAt ?: it.lastMessage?.createdAt) ?: 0L }
    }
    val dmUnread = state.dms.sumOf { it.unread }
    val incomingCount = snapshot.incoming.size

    Column(Modifier.fillMaxSize().background(SiowColors.Bg).statusBarsPadding()) {
        // ------------------------------------------------------------ header
        SiowScreenHeader(
            title = tr("friends.title"),
            subtitle = tr("friends.direct_messages") +
                if (snapshot.friends.isNotEmpty()) "  ·  " + tr("friends.friends_title") + " " + snapshot.friends.size else "",
            trailing = {
                SiowIconButton(
                    icon = if (showAdd) Icons.Default.Close else Icons.Default.Add,
                    contentDescription = tr("friends.add_friend"),
                    onClick = {
                        showAdd = !showAdd
                        if (!showAdd) {
                            lookup = null
                            lookupNote = null
                        }
                    },
                    tint = if (showAdd) SiowColors.Text else SiowColors.Accent,
                    background = if (showAdd) SiowColors.Surface2 else SiowColors.AccentSoft,
                    borderColor = if (showAdd) SiowColors.OutlineSoft else SiowColors.Accent.copy(alpha = 0.24f),
                )
            },
        )

        // ------------------------------------------------------------ add friend
        if (showAdd) {
            Surface(
                color = SiowColors.Surface,
                shape = RoundedCornerShape(22.dp),
                border = BorderStroke(1.dp, SiowColors.OutlineSoft),
                tonalElevation = 0.dp,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
            ) {
                Column(Modifier.padding(12.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        SiowField(
                            value = addName,
                            onValueChange = { v ->
                                addName = v.take(32)
                                lookupNote = null
                            },
                            placeholder = tr("friends.add_placeholder"),
                            leadingIcon = {
                                Icon(Icons.Default.Person, null, tint = SiowColors.Muted, modifier = Modifier.size(19.dp))
                            },
                            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                            keyboardActions = KeyboardActions(onSearch = { runLookup() }),
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.weight(1f),
                        )
                        SiowButton(
                            text = tr("friends.lookup"),
                            onClick = { runLookup() },
                            enabled = addName.trim().isNotEmpty() && !lookupBusy,
                            loading = lookupBusy,
                            modifier = Modifier.width(104.dp),
                        )
                    }
                    val note = lookupNote
                    if (note != null) {
                        Spacer(Modifier.height(8.dp))
                        if (lookupIsError) {
                            InlineError(note)
                        } else {
                            Text(note, style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
                        }
                    }
                    val lk = lookup
                    if (lk != null) {
                        Spacer(Modifier.height(10.dp))
                        LookupCard(
                            lookup = lk,
                            onOpenProfile = { onOpenProfile(lk.user.id) },
                            onSendRequest = {
                                store.sendFriendRequest(lk.user.username)
                                refreshLookupSoon(lk.user.username)
                            },
                            onAccept = {
                                lk.requestId?.let { store.acceptFriendRequest(it) }
                                refreshLookupSoon(lk.user.username)
                            },
                            onDecline = {
                                lk.requestId?.let { store.declineFriendRequest(it) }
                                refreshLookupSoon(lk.user.username)
                            },
                            onCancel = {
                                lk.requestId?.let { store.cancelFriendRequest(it) }
                                refreshLookupSoon(lk.user.username)
                            },
                            onBlock = {
                                store.blockUser(lk.user.id)
                                refreshLookupSoon(lk.user.username)
                            },
                            onUnblock = {
                                store.unblockUser(lk.user.id)
                                refreshLookupSoon(lk.user.username)
                            },
                            onMessage = {
                                val cid = lk.conversationId
                                if (cid != null) onOpenDm(cid) else openDm(lk.user.id)
                            },
                        )
                    }
                }
            }
        }

        // ------------------------------------------------------------ tabs
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 12.dp, vertical = 8.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            FriendsTabChip(
                text = tr("friends.tab_dms") + if (dmUnread > 0) " (${if (dmUnread > 99) "99+" else dmUnread})" else "",
                selected = tab == FRIENDS_TAB_DMS,
                onClick = { tab = FRIENDS_TAB_DMS },
            )
            FriendsTabChip(
                text = tr("friends.friends_title") + if (snapshot.friends.isNotEmpty()) " (${snapshot.friends.size})" else "",
                selected = tab == FRIENDS_TAB_FRIENDS,
                onClick = { tab = FRIENDS_TAB_FRIENDS },
            )
            FriendsTabChip(
                text = tr("friends.requests_title") + if (incomingCount > 0) " (${incomingCount})" else "",
                selected = tab == FRIENDS_TAB_REQUESTS,
                onClick = { tab = FRIENDS_TAB_REQUESTS },
            )
            FriendsTabChip(
                text = tr("friends.blocked_title") + if (snapshot.blocked.isNotEmpty()) " (${snapshot.blocked.size})" else "",
                selected = tab == FRIENDS_TAB_BLOCKED,
                onClick = { tab = FRIENDS_TAB_BLOCKED },
            )
        }

        // ------------------------------------------------------------ content
        PullToRefreshBox(
            isRefreshing = refreshing,
            onRefresh = {
                if (!refreshing) {
                    refreshing = true
                    store.refreshFriends()
                    scope.launch {
                        delay(650)
                        refreshing = false
                    }
                }
            },
            modifier = Modifier.weight(1f).fillMaxWidth(),
        ) {
        Box(Modifier.fillMaxSize()) {
            when (tab) {
                FRIENDS_TAB_DMS -> {
                    if (dms.isEmpty()) {
                        EmptyState(
                            icon = Icons.Default.Forum,
                            title = tr("friends.dms_empty"),
                            modifier = Modifier.align(Alignment.Center),
                        )
                    } else {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(bottom = 24.dp),
                        ) {
                            items(dms, key = { it.id }) { conv ->
                                val peer = conv.peer
                                val typing = state.dmTyping[conv.id] != null
                                val last = conv.lastMessage
                                val preview = when {
                                    typing -> typingLabel
                                    last == null -> noPreview
                                    last.isDeleted -> deletedLabel
                                    last.content.isNotBlank() -> {
                                        val text = plainContent(last.content, users, emojis, lang)
                                        if (last.user.id == state.me?.id) "$youLabel: $text" else text
                                    }
                                    else -> tr("friends.attachment_preview", "n" to last.attachments.size)
                                }
                                val stamp = Fmt.dayKey(last?.createdAt ?: conv.lastMessageAt)
                                val timeLabel = when {
                                    stamp.isEmpty() -> ""
                                    stamp == Fmt.dayKey(java.time.Instant.now().toString()) -> Fmt.timeShort(last?.createdAt ?: conv.lastMessageAt)
                                    else -> stamp
                                }
                                DmListRow(
                                    peer = peer,
                                    preview = preview,
                                    accentPreview = typing,
                                    timeLabel = timeLabel,
                                    unread = conv.unread,
                                    onClick = { store.setViewingDm(conv.id) },
                                )
                            }
                        }
                    }
                }

                FRIENDS_TAB_FRIENDS -> {
                    if (snapshot.friends.isEmpty()) {
                        EmptyState(
                            icon = Icons.Default.People,
                            title = tr("friends.empty"),
                            modifier = Modifier.align(Alignment.Center),
                        )
                    } else {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(bottom = 24.dp),
                        ) {
                            item(key = "hdr_f") {
                                SectionTitle(tr("friends.friends_title"), Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                            }
                            items(snapshot.friends, key = { it.user.id }) { entry ->
                                val u = entry.user
                                val presenceText = tr(presenceKey(u.online, u.presence))
                                SocialRow(
                                    user = u,
                                    subtitle = atHandle(u.username) + " · $presenceText",
                                    onClick = { onOpenProfile(u.id) },
                                    trailing = {
                                        IconButton(
                                            onClick = { openDm(u.id) },
                                            enabled = openingDmFor == null,
                                            modifier = Modifier.size(38.dp),
                                        ) {
                                            if (openingDmFor == u.id) {
                                                CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                                            } else {
                                                Icon(Icons.Default.Forum, contentDescription = tr("friends.message"), tint = SiowColors.Accent2, modifier = Modifier.size(20.dp))
                                            }
                                        }
                                        IconButton(
                                            onClick = { confirmRemove = entry },
                                            modifier = Modifier.size(38.dp),
                                        ) {
                                            Icon(Icons.Default.PersonRemove, contentDescription = tr("friends.remove_friend"), tint = SiowColors.Muted, modifier = Modifier.size(20.dp))
                                        }
                                    },
                                )
                            }
                        }
                    }
                }

                FRIENDS_TAB_REQUESTS -> {
                    val incoming = snapshot.incoming
                    val outgoing = snapshot.outgoing
                    if (incoming.isEmpty() && outgoing.isEmpty()) {
                        EmptyState(
                            icon = Icons.Default.People,
                            title = tr("friends.requests_title"),
                            body = tr("friends.requests_empty"),
                            modifier = Modifier.align(Alignment.Center),
                        )
                    } else {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(bottom = 24.dp),
                        ) {
                            if (incoming.isNotEmpty()) {
                                item(key = "hdr_in") {
                                    SectionTitle(tr("friends.incoming"), Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                                }
                                items(incoming, key = { "in:" + it.id }) { req ->
                                    RequestRow(
                                        req = req,
                                        primaryLabel = tr("friends.accept"),
                                        onPrimary = { store.acceptFriendRequest(req.id) },
                                        secondaryLabel = tr("friends.decline"),
                                        onSecondary = { store.declineFriendRequest(req.id) },
                                        onOpenProfile = { onOpenProfile(req.user.id) },
                                    )
                                }
                            }
                            if (outgoing.isNotEmpty()) {
                                item(key = "hdr_out") {
                                    SectionTitle(tr("friends.outgoing"), Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                                }
                                items(outgoing, key = { "out:" + it.id }) { req ->
                                    RequestRow(
                                        req = req,
                                        primaryLabel = tr("friends.cancel_request"),
                                        onPrimary = { store.cancelFriendRequest(req.id) },
                                        secondaryLabel = null,
                                        onSecondary = null,
                                        onOpenProfile = { onOpenProfile(req.user.id) },
                                    )
                                }
                            }
                        }
                    }
                }

                else -> {
                    if (snapshot.blocked.isEmpty()) {
                        EmptyState(
                            icon = Icons.Default.Person,
                            title = tr("friends.blocked_title"),
                            modifier = Modifier.align(Alignment.Center),
                        )
                    } else {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(bottom = 24.dp),
                        ) {
                            item(key = "hdr_b") {
                                SectionTitle(tr("friends.blocked_title"), Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                            }
                            items(snapshot.blocked, key = { it.user.id }) { b: BlockedUser ->
                                val u = b.user
                                SocialRow(
                                    user = u,
                                    subtitle = atHandle(u.username),
                                    showPresence = false,
                                    onClick = null,
                                    trailing = {
                                        TextButton(onClick = { store.unblockUser(u.id) }) {
                                            Text(tr("friends.unblock"), color = SiowColors.Accent2, fontWeight = FontWeight.SemiBold)
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
        }
    }

    val rem = confirmRemove
    if (rem != null) {
        val name = rem.user.displayName.ifBlank { rem.user.username.ifBlank { unknownLabel } }
        ConfirmDialog(
            title = tr("friends.remove_friend"),
            body = tr("friends.remove_confirm", "name" to name),
            confirmLabel = tr("friends.remove_friend"),
            onConfirm = {
                confirmRemove = null
                store.removeFriend(rem.user.id)
            },
            onDismiss = { confirmRemove = null },
        )
    }

    val blk = confirmBlock
    if (blk != null) {
        val name = blk.displayName.ifBlank { blk.username.ifBlank { unknownLabel } }
        ConfirmDialog(
            title = tr("friends.block"),
            body = tr("friends.block_confirm", "name" to name),
            confirmLabel = tr("friends.block"),
            onConfirm = {
                confirmBlock = null
                store.blockUser(blk.id)
                val lk = lookup
                if (lk != null && lk.user.id == blk.id) {
                    scope.launch {
                        delay(650)
                        try {
                            store.lookupUser(lk.user.username)?.let { lookup = it }
                        } catch (_: Throwable) {
                        }
                    }
                }
            },
            onDismiss = { confirmBlock = null },
        )
    }
}

@Composable
private fun FriendsTabChip(text: String, selected: Boolean, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(50),
        color = if (selected) SiowColors.Accent else SiowColors.Surface,
        contentColor = if (selected) SiowColors.AccentInk else SiowColors.TextDim,
        border = BorderStroke(1.dp, if (selected) Color.Transparent else SiowColors.OutlineSoft),
        tonalElevation = 0.dp,
        modifier = Modifier.clip(RoundedCornerShape(50)).clickable(onClick = onClick),
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 9.dp),
        )
    }
}

@Composable
private fun DmListRow(
    peer: SocialUser,
    preview: String,
    accentPreview: Boolean,
    timeLabel: String,
    unread: Long,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(18.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 3.dp)
            .clip(shape)
            .background(if (unread > 0) SiowColors.Surface2 else SiowColors.Surface)
            .border(1.dp, if (unread > 0) SiowColors.Outline else SiowColors.OutlineSoft, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SiowAvatar(
            initials = peer.initials,
            colorHex = peer.avatarColor,
            accentHex = peer.accentColor,
            avatarUrl = peer.avatarUrl,
            size = 46.dp,
            presence = PresenceInfo(peer.online, peer.presence),
        )
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = peer.displayName.ifBlank { peer.username },
                    style = MaterialTheme.typography.titleSmall,
                    color = SiowColors.Text,
                    fontWeight = if (unread > 0) FontWeight.Bold else FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (timeLabel.isNotBlank()) {
                    Text(timeLabel, style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted, maxLines = 1)
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = preview,
                    style = MaterialTheme.typography.bodySmall,
                    color = when {
                        accentPreview -> SiowColors.Accent2
                        unread > 0 -> SiowColors.TextDim
                        else -> SiowColors.Muted
                    },
                    fontWeight = if (unread > 0 && !accentPreview) FontWeight.Medium else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (unread > 0) UnreadBadge(unread)
            }
        }
    }
}

@Composable
private fun SocialRow(
    user: SocialUser,
    subtitle: String,
    showPresence: Boolean = true,
    onClick: (() -> Unit)?,
    trailing: @Composable () -> Unit,
) {
    val shape = RoundedCornerShape(18.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 3.dp)
            .clip(shape)
            .background(SiowColors.Surface)
            .border(1.dp, SiowColors.OutlineSoft, shape)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SiowAvatar(
            initials = user.initials,
            colorHex = user.avatarColor,
            accentHex = user.accentColor,
            avatarUrl = user.avatarUrl,
            size = 44.dp,
            presence = if (showPresence) PresenceInfo(user.online, user.presence) else null,
        )
        Column(Modifier.weight(1f)) {
            Text(
                text = user.displayName.ifBlank { user.username },
                style = MaterialTheme.typography.titleSmall,
                color = SiowColors.Text,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = SiowColors.Muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically) { trailing() }
    }
}

@Composable
private fun RequestRow(
    req: FriendRequest,
    primaryLabel: String,
    onPrimary: () -> Unit,
    secondaryLabel: String?,
    onSecondary: (() -> Unit)?,
    onOpenProfile: () -> Unit,
) {
    val u = req.user
    val shape = RoundedCornerShape(18.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 3.dp)
            .clip(shape)
            .background(SiowColors.Surface)
            .border(1.dp, SiowColors.OutlineSoft, shape)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SiowAvatar(
            initials = u.initials,
            colorHex = u.avatarColor,
            accentHex = u.accentColor,
            avatarUrl = u.avatarUrl,
            size = 44.dp,
            presence = PresenceInfo(u.online, u.presence),
            onClick = onOpenProfile,
        )
        Column(
            modifier = Modifier
                .weight(1f)
                .clip(RoundedCornerShape(8.dp))
                .clickable(onClick = onOpenProfile)
                .padding(vertical = 2.dp),
        ) {
            Text(
                text = u.displayName.ifBlank { u.username },
                style = MaterialTheme.typography.titleSmall,
                color = SiowColors.Text,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = atHandle(u.username),
                style = MaterialTheme.typography.bodySmall,
                color = SiowColors.Muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Button(
                onClick = onPrimary,
                shape = RoundedCornerShape(12.dp),
                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 0.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = SiowColors.Accent,
                    contentColor = SiowColors.AccentInk,
                    disabledContainerColor = SiowColors.Surface2,
                    disabledContentColor = SiowColors.Muted,
                ),
                modifier = Modifier.height(36.dp),
            ) {
                Text(primaryLabel, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, maxLines = 1)
            }
            if (secondaryLabel != null && onSecondary != null) {
                OutlinedButton(
                    onClick = onSecondary,
                    shape = RoundedCornerShape(12.dp),
                    border = BorderStroke(1.dp, SiowColors.Outline),
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 0.dp),
                    modifier = Modifier.height(36.dp),
                ) {
                    Text(secondaryLabel, style = MaterialTheme.typography.labelMedium, color = SiowColors.TextDim, maxLines = 1)
                }
            }
        }
    }
}

@Composable
private fun LookupCard(
    lookup: UserLookup,
    onOpenProfile: () -> Unit,
    onSendRequest: () -> Unit,
    onAccept: () -> Unit,
    onDecline: () -> Unit,
    onCancel: () -> Unit,
    onBlock: () -> Unit,
    onUnblock: () -> Unit,
    onMessage: () -> Unit,
) {
    val u = lookup.user
    val relLabel = when (lookup.relationship) {
        "friends" -> tr("friends.rel_friend")
        "incoming" -> tr("friends.rel_incoming")
        "outgoing" -> tr("friends.rel_outgoing")
        "blocked" -> tr("friends.rel_blocked")
        "self" -> tr("friends.rel_self")
        else -> tr("friends.rel_none")
    }
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = SiowColors.Surface2,
        border = BorderStroke(1.dp, SiowColors.OutlineSoft),
        tonalElevation = 0.dp,
    ) {
        Column(Modifier.fillMaxWidth().padding(12.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).clickable(onClick = onOpenProfile),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SiowAvatar(
                    initials = u.initials,
                    colorHex = u.avatarColor,
                    accentHex = u.accentColor,
                    avatarUrl = u.avatarUrl,
                    size = 44.dp,
                    presence = PresenceInfo(u.online, u.presence),
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        u.displayName.ifBlank { u.username },
                        style = MaterialTheme.typography.titleSmall,
                        color = SiowColors.Text,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(atHandle(u.username), style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted, maxLines = 1)
                    Text(relLabel, style = MaterialTheme.typography.labelSmall, color = SiowColors.Accent2, maxLines = 1)
                }
            }
            Spacer(Modifier.height(10.dp))
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                when (lookup.relationship) {
                    "none" -> LookupAction(tr("friends.send_request"), primary = true, onClick = onSendRequest)
                    "incoming" -> {
                        LookupAction(tr("friends.accept"), primary = true, onClick = onAccept)
                        LookupAction(tr("friends.decline"), primary = false, onClick = onDecline)
                    }
                    "outgoing" -> LookupAction(tr("friends.cancel_request"), primary = false, onClick = onCancel)
                    "friends" -> LookupAction(tr("friends.message"), primary = true, onClick = onMessage)
                    "blocked" -> LookupAction(tr("friends.unblock"), primary = true, onClick = onUnblock)
                    else -> Unit
                }
                if (lookup.relationship != "self" && lookup.relationship != "blocked") {
                    LookupAction(tr("friends.block"), primary = false, danger = true, onClick = onBlock)
                }
                if (lookup.relationship != "self") {
                    LookupAction(tr("friends.view_profile"), primary = false, onClick = onOpenProfile)
                }
            }
        }
    }
}

@Composable
private fun LookupAction(
    text: String,
    primary: Boolean,
    danger: Boolean = false,
    onClick: () -> Unit,
) {
    if (primary) {
        Button(
            onClick = onClick,
            shape = RoundedCornerShape(12.dp),
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 0.dp),
            colors = ButtonDefaults.buttonColors(containerColor = SiowColors.Accent, contentColor = SiowColors.AccentInk),
            modifier = Modifier.height(40.dp),
        ) {
            Text(text, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, maxLines = 1)
        }
    } else {
        OutlinedButton(
            onClick = onClick,
            shape = RoundedCornerShape(12.dp),
            border = BorderStroke(1.dp, if (danger) SiowColors.Danger.copy(alpha = 0.5f) else SiowColors.Outline),
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 0.dp),
            modifier = Modifier.height(40.dp),
        ) {
            Text(
                text,
                style = MaterialTheme.typography.labelMedium,
                color = if (danger) SiowColors.Danger else SiowColors.TextDim,
                maxLines = 1,
            )
        }
    }
}
