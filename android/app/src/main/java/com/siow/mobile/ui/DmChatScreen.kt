package com.siow.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.siow.mobile.data.AppState
import com.siow.mobile.data.ConnStatus
import com.siow.mobile.data.CustomEmoji
import com.siow.mobile.data.DmConversation
import com.siow.mobile.data.DmMessage
import com.siow.mobile.data.DmMessages
import com.siow.mobile.data.SendState
import com.siow.mobile.data.Store
import com.siow.mobile.data.UserBrief
import com.siow.mobile.data.isServerId
import com.siow.mobile.util.Fmt
import kotlin.math.abs
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

private data class DmRow(
    val key: String,
    val dayLabel: String? = null,
    val message: DmMessage? = null,
    val showHeader: Boolean = false,
)

private fun buildDmRows(list: List<DmMessage>, today: String, yesterday: String): List<DmRow> {
    val out = ArrayList<DmRow>(list.size + 4)
    var lastDay = ""
    var prev: DmMessage? = null
    for (m in list) {
        val day = Fmt.dayKey(m.createdAt)
        val newDay = day.isNotEmpty() && day != lastDay
        if (newDay) {
            val label = Fmt.relativeDay(m.createdAt, today, yesterday).ifBlank { day }
            out.add(DmRow(key = "day:${m.key}:$day", dayLabel = label))
        }
        val p = prev
        val pm = parseIsoMillis(p?.createdAt)
        val mm = parseIsoMillis(m.createdAt)
        val close = p != null && pm != null && mm != null && abs(mm - pm) <= 5 * 60 * 1000L
        val showHeader = p == null || newDay || p.user.id != m.user.id || !close
        out.add(DmRow(key = "msg:${m.key}", message = m, showHeader = showHeader))
        if (day.isNotEmpty()) lastDay = day
        prev = m
    }
    return out
}

@Composable
fun DmChatScreen(
    store: Store,
    state: AppState,
    conversation: DmConversation,
    onBack: () -> Unit,
    onOpenProfile: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val lang = LocalLang.current
    val allDms by store.dmMessages.collectAsState()
    val dm = allDms[conversation.id] ?: DmMessages()
    val listState = rememberLazyListState()
    val peer = conversation.peer

    val users = remember(state.users, state.me) {
        state.users.associate { it.id to it.brief } + (state.me?.let { mapOf(it.id to it.brief) } ?: emptyMap())
    }
    val emojis = remember(state.emojis) { state.emojis.associateBy { it.id } }

    val today = tr("chat.today")
    val yesterday = tr("chat.yesterday")
    val rows = remember(dm.list, lang) { buildDmRows(dm.list, today, yesterday) }
    val rowsReversed = remember(rows) { rows.asReversed() }

    var pendingNew by remember(conversation.id) { mutableStateOf(0) }
    var lastNewestKey by remember(conversation.id) { mutableStateOf<String?>(null) }

    LaunchedEffect(conversation.id) {
        store.loadDmMessages(conversation.id)
    }

    // Load older pages at the oldest edge.
    LaunchedEffect(listState, conversation.id) {
        snapshotFlow {
            val info = listState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            info.totalItemsCount > 0 && last >= info.totalItemsCount - 4
        }.distinctUntilChanged().collect { nearEnd ->
            if (nearEnd) {
                val cur = store.dmMessages.value[conversation.id] ?: return@collect
                if (cur.loaded && cur.hasMore && !cur.loadingOlder) store.loadOlderDm(conversation.id)
            }
        }
    }

    // Keep the conversation read while it is open.
    LaunchedEffect(dm.list.size, conversation.id) {
        if (dm.list.isNotEmpty() && state.viewingDmId == conversation.id && state.connection.status == ConnStatus.ONLINE) {
            store.markDmRead(conversation.id)
        }
    }

    val atBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            info.totalItemsCount == 0 || (info.visibleItemsInfo.minOfOrNull { it.index } ?: 0) <= 2
        }
    }
    LaunchedEffect(atBottom) {
        if (atBottom) pendingNew = 0
    }
    val newest = dm.list.lastOrNull()
    LaunchedEffect(newest?.key) {
        val key = newest?.key ?: return@LaunchedEffect
        val prevKey = lastNewestKey
        if (prevKey == null) {
            lastNewestKey = key
            return@LaunchedEffect
        }
        if (key == prevKey) return@LaunchedEffect
        lastNewestKey = key
        val fromMe = newest.user.id == state.me?.id
        if (fromMe || atBottom) listState.animateScrollToItem(0) else pendingNew += 1
    }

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
                        .padding(start = 4.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = tr("back"), tint = SiowColors.Text)
                    }
                    SiowAvatar(
                        initials = peer.initials,
                        colorHex = peer.avatarColor,
                        accentHex = peer.accentColor,
                        avatarUrl = peer.avatarUrl,
                        size = 40.dp,
                        presence = PresenceInfo(peer.online, peer.presence),
                        onClick = { onOpenProfile(peer.id) },
                    )
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            text = peer.displayName.ifBlank { peer.username },
                            style = MaterialTheme.typography.titleMedium,
                            color = SiowColors.Text,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = atHandle(peer.username) + " · " + tr(presenceKey(peer.online, peer.presence)),
                            style = MaterialTheme.typography.bodySmall,
                            color = presenceColor(peer.presence, peer.online),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    IconButton(onClick = { onOpenProfile(peer.id) }) {
                        Icon(Icons.Default.Person, contentDescription = tr("friends.view_profile"), tint = SiowColors.TextDim)
                    }
                }
                androidx.compose.material3.HorizontalDivider(color = SiowColors.OutlineSoft, thickness = 1.dp)
            }
        }

        // ------------------------------------------------------------ messages
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                !dm.loaded && dm.list.isEmpty() && dm.error == null -> LoadingState(
                    text = tr("loading"),
                    modifier = Modifier.align(Alignment.Center),
                )
                dm.error != null && dm.list.isEmpty() -> ErrorState(
                    text = dm.error ?: tr("chat.load_failed"),
                    onRetry = { store.loadDmMessages(conversation.id) },
                    modifier = Modifier.align(Alignment.Center),
                )
                dm.loaded && dm.list.isEmpty() -> EmptyState(
                    icon = Icons.Default.Forum,
                    title = tr("friends.no_preview"),
                    body = tr("friends.start_chat"),
                    modifier = Modifier.align(Alignment.Center),
                )
                dm.list.isNotEmpty() -> LazyColumn(
                    state = listState,
                    reverseLayout = true,
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(top = 10.dp, bottom = 8.dp),
                ) {
                    items(rowsReversed, key = { it.key }) { row ->
                        val day = row.dayLabel
                        val msg = row.message
                        if (day != null) {
                            DaySeparator(day)
                        } else if (msg != null) {
                            DmMessageRow(
                                store = store,
                                msg = msg,
                                showHeader = row.showHeader,
                                users = users,
                                emojis = emojis,
                                onOpenProfile = onOpenProfile,
                                onRetry = { if (msg.clientId.isNotEmpty()) store.retryDmMessage(msg.clientId) },
                            )
                        }
                    }
                    if (dm.hasMore || dm.loadingOlder) {
                        item(key = "older") {
                            Box(
                                modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (dm.loadingOlder) {
                                    CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
                                } else {
                                    TextButton(onClick = { store.loadOlderDm(conversation.id) }) {
                                        Text(tr("chat.load_older"), color = SiowColors.Accent2, style = MaterialTheme.typography.labelMedium)
                                    }
                                }
                            }
                        }
                    }
                    val loadErr = dm.error
                    if (loadErr != null) {
                        item(key = "load_err") {
                            InlineError(loadErr, Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
                        }
                    }
                }
            }

            if (pendingNew > 0) {
                Surface(
                    shape = RoundedCornerShape(50),
                    color = SiowColors.Accent,
                    contentColor = SiowColors.AccentInk,
                    shadowElevation = 6.dp,
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 10.dp)
                        .clip(RoundedCornerShape(50))
                        .clickable {
                            pendingNew = 0
                            scope.launch { listState.animateScrollToItem(0) }
                        },
                ) {
                    Text(
                        text = tr("chat.new_messages", "n" to pendingNew),
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                    )
                }
            }
        }

        // ------------------------------------------------------------ composer
        Column(Modifier.fillMaxWidth().background(SiowColors.Surface)) {
            val typing = state.dmTyping[conversation.id]
            if (typing != null) {
                Text(
                    text = typingText(listOf(typing)),
                    style = MaterialTheme.typography.labelSmall,
                    color = SiowColors.Accent2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 5.dp),
                )
            }
            SiowComposer(
                store = store,
                state = state,
                placeholder = tr("chat.dm_placeholder", "name" to peer.displayName.ifBlank { peer.username }),
                disabledReason = if (!conversation.canSend) tr("chat.blocked_dm") else null,
                showGif = true,
                allowMusicCommands = false,
                musicAllowed = false,
                mentionCandidates = emptyList(),
                onSend = { text, atts ->
                    store.sendDmMessage(conversation.id, text, atts)
                },
                onTyping = { store.sendDmTyping(conversation.id) },
                onStopTyping = { store.stopDmTyping(conversation.id) },
            )
        }
    }
}

@Composable
private fun DmMessageRow(
    store: Store,
    msg: DmMessage,
    showHeader: Boolean,
    users: Map<String, UserBrief>,
    emojis: Map<String, CustomEmoji>,
    onOpenProfile: (String) -> Unit,
    onRetry: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp, vertical = 1.dp)
            .clip(RoundedCornerShape(14.dp))
            .padding(horizontal = 6.dp, vertical = if (showHeader) 7.dp else 3.dp),
        verticalAlignment = Alignment.Top,
    ) {
        Box(Modifier.width(46.dp)) {
            if (showHeader) {
                SiowAvatar(
                    initials = msg.user.initials,
                    colorHex = msg.user.avatarColor,
                    accentHex = msg.user.accent,
                    avatarUrl = msg.user.avatarUrl,
                    size = 38.dp,
                    onClick = { onOpenProfile(msg.user.id) },
                )
            }
        }
        Column(Modifier.weight(1f)) {
            if (showHeader) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = msg.user.displayName.ifBlank { msg.user.username },
                        style = MaterialTheme.typography.titleSmall,
                        color = SiowColors.Text,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .clickable { onOpenProfile(msg.user.id) },
                    )
                    Text(
                        text = Fmt.timeShort(msg.createdAt),
                        style = MaterialTheme.typography.labelSmall,
                        color = SiowColors.Muted,
                        maxLines = 1,
                    )
                }
            }
            if (msg.isDeleted) {
                Text(
                    text = tr("chat.deleted_message"),
                    style = MaterialTheme.typography.bodyMedium,
                    color = SiowColors.Muted,
                    fontStyle = FontStyle.Italic,
                    modifier = Modifier.padding(top = 2.dp, bottom = 2.dp),
                )
            } else {
                if (msg.content.isNotBlank()) {
                    MessageText(
                        text = msg.content,
                        store = store,
                        users = users,
                        emojis = emojis,
                        onMentionClick = onOpenProfile,
                        modifier = Modifier.fillMaxWidth().padding(top = 1.dp, bottom = 1.dp),
                    )
                }
                if (msg.attachments.isNotEmpty()) {
                    AttachmentGrid(
                        store = store,
                        attachments = msg.attachments,
                        modifier = Modifier.padding(top = 6.dp, end = 6.dp),
                    )
                }
            }
            when (msg.sendState) {
                SendState.PENDING -> Row(
                    modifier = Modifier.padding(top = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    CircularProgressIndicator(color = SiowColors.Muted, strokeWidth = 1.5.dp, modifier = Modifier.size(11.dp))
                    Text(tr("chat.pending"), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted)
                }
                SendState.FAILED -> Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(Icons.Default.Warning, contentDescription = null, tint = SiowColors.Danger, modifier = Modifier.size(13.dp))
                    val raw = msg.localError
                    val err = if (raw != null) (if (raw.startsWith("@")) store.str(raw.removePrefix("@")) else raw) else null
                    val label = tr("chat.failed") + (err?.let { " · " + it } ?: "")
                    Text(
                        text = label,
                        style = MaterialTheme.typography.labelSmall,
                        color = SiowColors.Danger,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        onClick = onRetry,
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                        modifier = Modifier.height(28.dp),
                    ) {
                        Text(tr("chat.retry"), style = MaterialTheme.typography.labelSmall, color = SiowColors.Accent2, fontWeight = FontWeight.Bold)
                    }
                }
                SendState.SENT -> Unit
            }
        }
    }
}
