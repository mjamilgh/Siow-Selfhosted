package com.siow.mobile.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Reply
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.EmojiEmotions
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.siow.mobile.data.AppState
import com.siow.mobile.data.Channel as SiowChannel
import com.siow.mobile.data.ChannelMessages
import com.siow.mobile.data.CustomEmoji
import com.siow.mobile.data.Message
import com.siow.mobile.data.Reaction
import com.siow.mobile.data.ReplyPreview
import com.siow.mobile.data.SearchHit
import com.siow.mobile.data.SendState
import com.siow.mobile.data.Store
import com.siow.mobile.data.ToastKind
import com.siow.mobile.data.UserBrief
import com.siow.mobile.data.isServerId
import com.siow.mobile.data.toEditableEmojiText
import com.siow.mobile.util.Fmt
import com.siow.mobile.util.Strings
import java.time.Instant
import java.time.OffsetDateTime
import kotlin.math.abs
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import org.json.JSONObject

private const val GROUP_WINDOW_MS = 5 * 60 * 1000L

private data class ChatRow(
    val key: String,
    val dayLabel: String? = null,
    val message: Message? = null,
    val showHeader: Boolean = false,
)

internal fun parseIsoMillis(iso: String?): Long? {
    if (iso.isNullOrBlank()) return null
    return try {
        OffsetDateTime.parse(iso).toInstant().toEpochMilli()
    } catch (_: Throwable) {
        try {
            Instant.parse(iso).toEpochMilli()
        } catch (_: Throwable) {
            null
        }
    }
}

private val mentionOrEmojiTok = Regex("<@([A-Za-z0-9_\\-]{1,64})>|<ce:([A-Za-z0-9_\\-]{1,64})>")

/** Human-readable single-line text: converts `<@id>` and `<ce:id>` tokens for previews. */
fun plainContent(
    text: String,
    users: Map<String, UserBrief> = emptyMap(),
    emojis: Map<String, CustomEmoji> = emptyMap(),
    lang: String = "en",
): String {
    if (text.isEmpty()) return ""
    if (!text.contains("<@") && !text.contains("<ce:")) return text
    return mentionOrEmojiTok.replace(text) { m ->
        val uid = m.groupValues[1]
        if (uid.isNotEmpty()) {
            val u = users[uid]
            if (u != null) atHandle(u.username) else Strings.t(lang, "chat.mention_unknown")
        } else {
            val e = emojis[m.groupValues[2]]
            if (e != null) ":${e.shortcode}:" else Strings.t(lang, "chat.emoji_unavailable")
        }
    }
}

@Composable
fun typingText(users: List<UserBrief>): String {
    fun name(u: UserBrief) = u.displayName.ifBlank { u.username }
    return when (users.size) {
        0 -> ""
        1 -> tr("chat.typing_one", "name" to name(users[0]))
        2 -> tr("chat.typing_two", "a" to name(users[0]), "b" to name(users[1]))
        else -> tr("chat.typing_many")
    }
}

private fun buildChatRows(list: List<Message>, today: String, yesterday: String): List<ChatRow> {
    val out = ArrayList<ChatRow>(list.size + 4)
    var lastDay = ""
    var prev: Message? = null
    for (m in list) {
        val day = Fmt.dayKey(m.createdAt)
        val newDay = day.isNotEmpty() && day != lastDay
        if (newDay) {
            val label = Fmt.relativeDay(m.createdAt, today, yesterday).ifBlank { day }
            out.add(ChatRow(key = "day:${m.key}:$day", dayLabel = label))
        }
        val p = prev
        val pm = parseIsoMillis(p?.createdAt)
        val mm = parseIsoMillis(m.createdAt)
        val close = p != null && pm != null && mm != null && abs(mm - pm) <= GROUP_WINDOW_MS
        val showHeader = p == null || newDay || p.user.id != m.user.id || !close
        out.add(ChatRow(key = "msg:${m.key}", message = m, showHeader = showHeader))
        if (day.isNotEmpty()) lastDay = day
        prev = m
    }
    return out
}

private fun copyText(context: Context, text: String) {
    try {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        cm.setPrimaryClip(ClipData.newPlainText("Siow", text))
    } catch (_: Throwable) {
    }
}

@Composable
fun ChatScreen(
    store: Store,
    state: AppState,
    channel: SiowChannel,
    onBack: () -> Unit,
    onOpenProfile: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val lang = LocalLang.current
    val allMessages by store.messages.collectAsState()
    val cm = allMessages[channel.id] ?: ChannelMessages()
    val listState = rememberLazyListState()

    var replying by remember(channel.id) { mutableStateOf<Message?>(null) }
    var editing by remember(channel.id) { mutableStateOf<Message?>(null) }
    var actionsFor by remember(channel.id) { mutableStateOf<Message?>(null) }
    var reactingTo by remember(channel.id) { mutableStateOf<Message?>(null) }
    var deleting by remember(channel.id) { mutableStateOf<Message?>(null) }
    var showPins by remember(channel.id) { mutableStateOf(false) }
    var showSearch by remember(channel.id) { mutableStateOf(false) }
    var showOverflow by remember(channel.id) { mutableStateOf(false) }
    var showEditChannel by remember(channel.id) { mutableStateOf(false) }
    var confirmDeleteChannel by remember(channel.id) { mutableStateOf(false) }
    var pendingNew by remember(channel.id) { mutableStateOf(0) }
    var lastNewestKey by remember(channel.id) { mutableStateOf<String?>(null) }

    val users = remember(state.users, state.me) {
        state.users.associate { it.id to it.brief } + (state.me?.let { mapOf(it.id to it.brief) } ?: emptyMap())
    }
    val emojis = remember(state.emojis) { state.emojis.associateBy { it.id } }
    val briefs = remember(state.users, state.me) {
        state.users.map { it.brief } + listOfNotNull(state.me?.brief)
    }
    val roleById = remember(state.users) {
        state.users.associate { it.id to (it.roleColor to it.roleName) }
    }
    val mentionCandidates = remember(state.mentionable[channel.id], state.users) { store.mentionCandidates(channel.id) }

    val today = tr("chat.today")
    val yesterday = tr("chat.yesterday")
    val rows = remember(cm.list, lang) { buildChatRows(cm.list, today, yesterday) }
    val rowsReversed = remember(rows) { rows.asReversed() }

    val canManage = store.canManageChannel(channel)
    val canSend = store.canSend(channel)
    val canReact = store.canAddReactions(channel)

    LaunchedEffect(channel.id) {
        store.loadMessages(channel.id)
    }

    // Load older pages when the user scrolls to the oldest edge (end of the reversed list).
    LaunchedEffect(listState, channel.id) {
        snapshotFlow {
            val info = listState.layoutInfo
            val last = info.visibleItemsInfo.lastOrNull()?.index ?: -1
            info.totalItemsCount > 0 && last >= info.totalItemsCount - 4
        }.distinctUntilChanged().collect { nearEnd ->
            if (nearEnd) {
                val cur = store.messages.value[channel.id] ?: return@collect
                if (cur.loaded && cur.hasMore && !cur.loadingOlder) store.loadOlder(channel.id)
            }
        }
    }

    // Stay pinned to the newest message while at the bottom; otherwise count new arrivals.
    val atBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            info.totalItemsCount == 0 || (info.visibleItemsInfo.minOfOrNull { it.index } ?: 0) <= 2
        }
    }
    LaunchedEffect(atBottom) {
        if (atBottom) pendingNew = 0
    }
    val newestMsg = cm.list.lastOrNull()
    LaunchedEffect(newestMsg?.key) {
        val key = newestMsg?.key ?: return@LaunchedEffect
        val prevKey = lastNewestKey
        if (prevKey == null) {
            lastNewestKey = key
            return@LaunchedEffect
        }
        if (key == prevKey) return@LaunchedEffect
        lastNewestKey = key
        val fromMe = newestMsg.user.id == state.me?.id
        if (fromMe || atBottom) {
            listState.animateScrollToItem(0)
        } else {
            pendingNew += 1
        }
    }

    // Jump/highlight target (from search results or pins).
    val highlightId = state.highlightMessageId
    val highlightIdx = if (highlightId != null) rowsReversed.indexOfFirst { it.message?.id == highlightId } else -1
    LaunchedEffect(highlightId, highlightIdx, channel.id) {
        if (highlightId == null) return@LaunchedEffect
        if (highlightIdx >= 0) {
            listState.animateScrollToItem(highlightIdx)
            delay(2800)
            store.clearHighlight()
        } else {
            delay(4000)
            if (state.highlightMessageId == highlightId) store.clearHighlight()
        }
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
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .background(SiowColors.Accent2.copy(alpha = 0.12f)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text("#", color = SiowColors.Accent2, fontWeight = FontWeight.Bold, fontSize = 20.sp)
                    }
                    Spacer(Modifier.width(10.dp))
                    Column(Modifier.weight(1f)) {
                        Text(
                            channel.name,
                            style = MaterialTheme.typography.titleMedium,
                            color = SiowColors.Text,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val subtitle = channel.topic?.takeIf { it.isNotBlank() }
                            ?: state.server?.let { tr("chats.server_members", "n" to it.userCount) }
                            ?: tr("chats.text_channels")
                        Text(
                            subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.Muted,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    IconButton(onClick = { showSearch = true }) {
                        Icon(Icons.Default.Search, contentDescription = tr("search"), tint = SiowColors.TextDim)
                    }
                    IconButton(onClick = { showPins = true }) {
                        Icon(Icons.Default.PushPin, contentDescription = tr("chat.pin_title"), tint = SiowColors.TextDim)
                    }
                    if (canManage) {
                        Box {
                            IconButton(onClick = { showOverflow = true }) {
                                Icon(Icons.Default.MoreVert, contentDescription = tr("more"), tint = SiowColors.TextDim)
                            }
                            DropdownMenu(
                                expanded = showOverflow,
                                onDismissRequest = { showOverflow = false },
                                containerColor = SiowColors.Surface2,
                                shape = RoundedCornerShape(16.dp),
                            ) {
                                DropdownMenuItem(
                                    text = { Text(tr("chats.edit_channel"), color = SiowColors.Text) },
                                    leadingIcon = { Icon(Icons.Default.Edit, null, tint = SiowColors.TextDim, modifier = Modifier.size(18.dp)) },
                                    onClick = {
                                        showOverflow = false
                                        showEditChannel = true
                                    },
                                )
                                DropdownMenuItem(
                                    text = { Text(tr("chats.delete_channel"), color = SiowColors.Danger) },
                                    leadingIcon = { Icon(Icons.Default.Delete, null, tint = SiowColors.Danger, modifier = Modifier.size(18.dp)) },
                                    onClick = {
                                        showOverflow = false
                                        confirmDeleteChannel = true
                                    },
                                )
                            }
                        }
                    }
                }
                androidx.compose.material3.HorizontalDivider(color = SiowColors.OutlineSoft, thickness = 1.dp)
            }
        }

        // ------------------------------------------------------------ messages
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when {
                !cm.loaded && cm.list.isEmpty() && cm.error == null -> LoadingState(
                    text = tr("loading"),
                    modifier = Modifier.align(Alignment.Center),
                )
                cm.error != null && cm.list.isEmpty() -> ErrorState(
                    text = cm.error ?: tr("chat.load_failed"),
                    onRetry = { store.loadMessages(channel.id, force = true) },
                    modifier = Modifier.align(Alignment.Center),
                )
                cm.loaded && cm.list.isEmpty() -> EmptyState(
                    icon = Icons.Default.Forum,
                    title = tr("chat.empty_title"),
                    body = tr("chat.empty_body"),
                    modifier = Modifier.align(Alignment.Center),
                )
                cm.list.isNotEmpty() -> LazyColumn(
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
                            val role = roleById[msg.user.id]
                            MessageRow(
                                store = store,
                                msg = msg,
                                showHeader = row.showHeader,
                                users = users,
                                emojis = emojis,
                                meId = state.me?.id,
                                roleColorHex = role?.first,
                                roleName = role?.second,
                                highlighted = highlightId != null && msg.id == highlightId,
                                canReact = canReact,
                                onMore = { actionsFor = msg },
                                onOpenProfile = onOpenProfile,
                                onReactionClick = { r ->
                                    val mine = state.me?.id != null && r.users.any { it.id == state.me?.id }
                                    scope.launch {
                                        if (mine) store.removeReaction(msg.id, r.emoji) else store.toggleReaction(msg.id, r.emoji)
                                    }
                                },
                                onAddReaction = {
                                    if (canReact) reactingTo = msg
                                },
                                onReplyJump = { rid ->
                                    if (rid > 0) store.jumpToMessage(channel.id, rid)
                                },
                                onRetry = { if (msg.clientId.isNotEmpty()) store.retryMessage(msg.clientId) },
                            )
                        }
                    }
                    if (cm.hasMore || cm.loadingOlder) {
                        item(key = "older") {
                            Box(
                                modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (cm.loadingOlder) {
                                    CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
                                } else {
                                    TextButton(onClick = { store.loadOlder(channel.id) }) {
                                        Text(tr("chat.load_older"), color = SiowColors.Accent2, style = MaterialTheme.typography.labelMedium)
                                    }
                                }
                            }
                        }
                    }
                    val loadErr = cm.error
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
            val typing = state.typing[channel.id].orEmpty()
            if (typing.isNotEmpty()) {
                Text(
                    text = typingText(typing),
                    style = MaterialTheme.typography.labelSmall,
                    color = SiowColors.Accent2,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.padding(start = 16.dp, end = 16.dp, top = 5.dp),
                )
            }
            val editMsg = editing
            val replyMsg = replying
            val editSeed = editMsg?.let { m ->
                m.id to toEditableMentionText(toEditableEmojiText(m.content, state.emojis), briefs)
            }
            val replyTo = replyMsg?.let { m ->
                ReplyPreview(
                    id = m.id,
                    channelId = channel.id,
                    user = m.user,
                    content = if (m.isDeleted) "" else m.content,
                    deleted = m.isDeleted,
                    attachments = if (m.isDeleted) emptyList() else m.attachments,
                )
            }
            SiowComposer(
                store = store,
                state = state,
                placeholder = if (replyMsg != null) {
                    tr("chat.reply_placeholder", "name" to replyMsg.user.displayName.ifBlank { replyMsg.user.username })
                } else {
                    // Keep "#channel" as one left-to-right run so RTL doesn't reorder it to "channel#".
                    tr("chat.message_placeholder", "name" to "\u2066#${channel.name}\u2069")
                },
                disabledReason = if (!canSend) tr("chat.no_send_permission") else null,
                editSeed = editSeed,
                replyTo = replyTo,
                replyName = replyMsg?.user?.displayName?.ifBlank { replyMsg?.user?.username },
                showGif = true,
                allowMusicCommands = true,
                musicAllowed = store.canUseMusic(channel),
                mentionCandidates = mentionCandidates,
                onSend = { text, atts ->
                    if (editMsg != null) {
                        val resolved = resolveMentionsForSend(text, mentionCandidates)
                        scope.launch {
                            val ok = store.editMessage(editMsg.id, resolved)
                            if (ok) editing = null
                        }
                    } else {
                        store.sendMessage(
                            channelId = channel.id,
                            content = resolveMentionsForSend(text, mentionCandidates),
                            attachments = atts,
                            replyToId = replyMsg?.id,
                        )
                        replying = null
                    }
                },
                onSendCommand = { store.musicCommand(channel.id, it) },
                onCancelEdit = { editing = null },
                onCancelReply = { replying = null },
                onTyping = { store.sendTyping(channel.id) },
                onStopTyping = { store.stopTyping(channel.id) },
            )
        }
    }

    // ------------------------------------------------------------ sheets & dialogs
    val act = actionsFor
    if (act != null) {
        val mine = act.user.id == state.me?.id
        val sent = act.sendState == SendState.SENT && isServerId(act.id)
        val canEdit = sent && mine && !act.isDeleted && store.canEditOwn(channel)
        val canDelete = sent && !act.isDeleted &&
            ((mine && store.canDeleteOwn(channel)) || (!mine && (store.canDeleteOthers(channel) || store.canManageMessages(channel))))
        val canPin = sent && !act.isDeleted && store.canPin(channel)
        val canReactHere = sent && !act.isDeleted && canReact
        SiowSheet(title = tr("chat.actions"), onDismiss = { actionsFor = null }) {
            if (canReactHere) {
                SheetAction(Icons.Default.EmojiEmotions, tr("chat.reactions_title"), SiowColors.Accent2) {
                    actionsFor = null
                    reactingTo = act
                }
            }
            if (!act.isDeleted && sent) {
                SheetAction(Icons.AutoMirrored.Filled.Reply, tr("reply"), SiowColors.Text) {
                    actionsFor = null
                    editing = null
                    replying = act
                }
            }
            if (canEdit) {
                SheetAction(Icons.Default.Edit, tr("edit"), SiowColors.Text) {
                    actionsFor = null
                    replying = null
                    editing = act
                }
            }
            if (canPin) {
                val pinned = act.pinnedAt != null
                SheetAction(Icons.Default.PushPin, if (pinned) tr("unpin") else tr("pin"), SiowColors.Text) {
                    actionsFor = null
                    scope.launch { store.setPinned(act.id, !pinned) }
                }
            }
            if (act.content.isNotBlank() && !act.isDeleted) {
                SheetAction(Icons.Default.ContentCopy, tr("copy"), SiowColors.Text) {
                    actionsFor = null
                    copyText(context, plainContent(act.content, users, emojis, lang))
                    store.toast(ToastKind.OK, store.str("copied"))
                }
            }
            if (canDelete) {
                SheetAction(Icons.Default.Delete, tr("delete"), SiowColors.Danger) {
                    actionsFor = null
                    deleting = act
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }

    val react = reactingTo
    if (react != null) {
        SiowSheet(title = tr("chat.reactions_title"), onDismiss = { reactingTo = null }) {
            EmojiPickerContent(
                store = store,
                state = state,
                reactionMode = true,
                onPick = { emoji ->
                    reactingTo = null
                    scope.launch { store.toggleReaction(react.id, emoji) }
                },
            )
        }
    }

    val del = deleting
    if (del != null) {
        ConfirmDialog(
            title = tr("chat.delete_confirm_title"),
            body = tr("chat.delete_confirm_body"),
            confirmLabel = tr("delete"),
            onConfirm = {
                deleting = null
                scope.launch { store.deleteMessage(del.id) }
            },
            onDismiss = { deleting = null },
        )
    }

    if (showPins) {
        SiowSheet(title = tr("chat.pin_title"), onDismiss = { showPins = false }) {
            PinsSheetContent(
                store = store,
                channel = channel,
                users = users,
                emojis = emojis,
                onJump = { id ->
                    showPins = false
                    store.jumpToMessage(channel.id, id)
                },
            )
        }
    }

    if (showSearch) {
        SiowSheet(title = tr("chat.search_title"), onDismiss = { showSearch = false }) {
            SearchSheetContent(
                store = store,
                channel = channel,
                users = users,
                emojis = emojis,
                onJump = { hit ->
                    showSearch = false
                    if (hit.channelId != channel.id) store.setViewingChannel(hit.channelId)
                    store.jumpToMessage(hit.channelId, hit.id)
                },
            )
        }
    }

    if (showEditChannel) {
        EditChannelDialog(
            store = store,
            channel = channel,
            onDismiss = { showEditChannel = false },
            onSaved = { showEditChannel = false },
        )
    }

    if (confirmDeleteChannel) {
        ConfirmDialog(
            title = tr("chats.delete_channel"),
            body = tr("chats.delete_channel_confirm", "name" to channel.name),
            confirmLabel = tr("delete"),
            onConfirm = {
                confirmDeleteChannel = false
                scope.launch {
                    try {
                        store.deleteChannel(channel.id)
                        store.toast(ToastKind.OK, store.str("chats.channel_deleted"))
                        onBack()
                    } catch (e: Throwable) {
                        store.toast(ToastKind.ERROR, store.errorText(e))
                    }
                }
            },
            onDismiss = { confirmDeleteChannel = false },
        )
    }
}

@Composable
private fun SheetAction(icon: ImageVector, label: String, tint: Color, onClick: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .clickable(onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(RoundedCornerShape(11.dp))
                .background(tint.copy(alpha = 0.11f)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = tint, modifier = Modifier.size(19.dp))
        }
        Text(label, style = MaterialTheme.typography.bodyLarge, color = tint, fontWeight = FontWeight.Medium)
    }
}

@Composable
internal fun DaySeparator(label: String) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.weight(1f).height(1.dp).background(SiowColors.OutlineSoft))
        Text(label, style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted, fontWeight = FontWeight.SemiBold)
        Box(Modifier.weight(1f).height(1.dp).background(SiowColors.OutlineSoft))
    }
}

@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
private fun MessageRow(
    store: Store,
    msg: Message,
    showHeader: Boolean,
    users: Map<String, UserBrief>,
    emojis: Map<String, CustomEmoji>,
    meId: String?,
    roleColorHex: String?,
    roleName: String?,
    highlighted: Boolean,
    canReact: Boolean,
    onMore: () -> Unit,
    onOpenProfile: (String) -> Unit,
    onReactionClick: (Reaction) -> Unit,
    onAddReaction: () -> Unit,
    onReplyJump: (Long) -> Unit,
    onRetry: () -> Unit,
) {
    val nameColor = remember(roleColorHex) { parseHexColor(roleColorHex, SiowColors.Text) }
    val ready = !msg.isDeleted && msg.sendState == SendState.SENT && isServerId(msg.id)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp, vertical = 1.dp)
            .clip(RoundedCornerShape(14.dp))
            .background(if (highlighted) SiowColors.Accent.copy(alpha = 0.12f) else Color.Transparent)
            .combinedClickable(onClick = {}, onLongClick = onMore)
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
                        color = nameColor,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .clip(RoundedCornerShape(4.dp))
                            .clickable { onOpenProfile(msg.user.id) },
                    )
                    if (!roleName.isNullOrBlank()) {
                        Text(
                            text = roleName,
                            style = MaterialTheme.typography.labelSmall,
                            color = nameColor.copy(alpha = 0.9f),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Text(
                        text = Fmt.timeShort(msg.createdAt),
                        style = MaterialTheme.typography.labelSmall,
                        color = SiowColors.Muted,
                        maxLines = 1,
                    )
                    if (msg.pinnedAt != null) {
                        Icon(
                            Icons.Default.PushPin,
                            contentDescription = tr("chat.pinned"),
                            tint = SiowColors.Accent2,
                            modifier = Modifier.size(12.dp),
                        )
                    }
                    if (msg.editedAt != null && !msg.isDeleted) {
                        Text(tr("chat.edited"), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted, maxLines = 1)
                    }
                    Spacer(Modifier.weight(1f))
                    IconButton(onClick = onMore, modifier = Modifier.size(34.dp)) {
                        Icon(Icons.Default.MoreVert, contentDescription = tr("chat.actions"), tint = SiowColors.Muted, modifier = Modifier.size(18.dp))
                    }
                }
            }
            val rp = msg.replyPreview
            if (rp != null && !msg.isDeleted) {
                ReplyPreviewLine(
                    preview = rp,
                    users = users,
                    onClick = { if (rp.id > 0) onReplyJump(rp.id) },
                    modifier = Modifier.padding(top = 2.dp, bottom = 3.dp, end = 6.dp),
                )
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
                if (ready && (msg.reactions.isNotEmpty() || canReact)) {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (r in msg.reactions) {
                            val mine = meId != null && r.users.any { it.id == meId }
                            ReactionChip(
                                reaction = r,
                                mine = mine,
                                store = store,
                                emojis = emojis,
                                onClick = { onReactionClick(r) },
                            )
                        }
                        if (canReact) {
                            Surface(
                                shape = RoundedCornerShape(50),
                                color = SiowColors.Surface2,
                                border = BorderStroke(1.dp, SiowColors.Outline),
                                modifier = Modifier
                                    .clip(RoundedCornerShape(50))
                                    .clickable(onClick = onAddReaction),
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Icon(Icons.Default.EmojiEmotions, contentDescription = tr("chat.reactions_title"), tint = SiowColors.TextDim, modifier = Modifier.size(15.dp))
                                }
                            }
                        }
                    }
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
                    val label = tr("chat.failed") + (msg.localError?.let { " · " + errLabel(store, it) } ?: "")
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

@Composable
private fun errLabel(store: Store, raw: String): String =
    if (raw.startsWith("@")) store.str(raw.removePrefix("@")) else raw

@Composable
private fun ReplyPreviewLine(
    preview: ReplyPreview,
    users: Map<String, UserBrief>,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val author = users[preview.user.id]?.displayName?.ifBlank { users[preview.user.id]?.username } ?: preview.user.displayName.ifBlank { preview.user.username }
    val text = replyPreviewText(preview)
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(8.dp))
            .clickable(onClick = onClick)
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            Modifier
                .width(3.dp)
                .height(16.dp)
                .clip(RoundedCornerShape(2.dp))
                .background(if (preview.deleted) SiowColors.Muted else SiowColors.Accent2),
        )
        Text(
            text = author,
            style = MaterialTheme.typography.labelSmall,
            color = if (preview.deleted) SiowColors.Muted else SiowColors.Accent2,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
        Text(
            text = text.ifBlank { tr("chat.deleted_message") },
            style = MaterialTheme.typography.labelSmall,
            color = SiowColors.Muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun ReactionChip(
    reaction: Reaction,
    mine: Boolean,
    store: Store,
    emojis: Map<String, CustomEmoji>,
    onClick: () -> Unit,
) {
    val custom = if (reaction.emoji.startsWith("ce:")) {
        val id = reaction.emoji.removePrefix("ce:")
        emojis[id]?.takeIf { it.enabled } ?: reaction.customEmoji?.takeIf { it.enabled }
    } else null
    val customUrl = store.fileUrl(custom?.url)
    Surface(
        shape = RoundedCornerShape(50),
        color = if (mine) SiowColors.Accent.copy(alpha = 0.28f) else SiowColors.Surface2,
        border = BorderStroke(1.dp, if (mine) SiowColors.Accent.copy(alpha = 0.65f) else SiowColors.Outline),
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (reaction.emoji.startsWith("ce:")) {
                if (customUrl != null && custom != null) {
                    AsyncImage(
                        model = ImageRequest.Builder(LocalContext.current).data(customUrl).build(),
                        contentDescription = ":${custom.shortcode}:",
                        modifier = Modifier.size(18.dp),
                    )
                } else {
                    Text(
                        ":${custom?.shortcode ?: "?"}:",
                        style = MaterialTheme.typography.labelSmall,
                        color = SiowColors.Muted,
                        maxLines = 1,
                    )
                }
            } else {
                Text(reaction.emoji, fontSize = 14.sp, maxLines = 1)
            }
            Text(
                text = reaction.count.toString(),
                style = MaterialTheme.typography.labelSmall,
                color = if (mine) SiowColors.Text else SiowColors.TextDim,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun PinsSheetContent(
    store: Store,
    channel: SiowChannel,
    users: Map<String, UserBrief>,
    emojis: Map<String, CustomEmoji>,
    onJump: (Long) -> Unit,
) {
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var pins by remember { mutableStateOf<List<Message>>(emptyList()) }
    var reload by remember { mutableStateOf(0) }
    LaunchedEffect(channel.id, reload) {
        loading = true
        error = null
        try {
            pins = store.loadPins(channel.id)
        } catch (e: Throwable) {
            error = store.errorText(e)
        }
        loading = false
    }
    when {
        loading -> LoadingState(tr("chat.pin_loading"))
        error != null -> ErrorState(error ?: tr("err_generic"), onRetry = { reload += 1 })
        pins.isEmpty() -> EmptyState(icon = Icons.Default.PushPin, title = tr("chat.pin_empty"))
        else -> LazyColumn(Modifier.fillMaxWidth().heightIn(max = 420.dp)) {
            items(pins, key = { it.id }) { m ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onJump(m.id) }
                        .padding(horizontal = 20.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    SiowAvatar(
                        initials = m.user.initials,
                        colorHex = m.user.avatarColor,
                        accentHex = m.user.accent,
                        avatarUrl = m.user.avatarUrl,
                        size = 34.dp,
                    )
                    Column(Modifier.weight(1f)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                m.user.displayName.ifBlank { m.user.username },
                                style = MaterialTheme.typography.labelLarge,
                                color = SiowColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            Text(Fmt.timeShort(m.createdAt), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted)
                        }
                        val preview = if (m.isDeleted) tr("chat.deleted_message") else plainContent(m.content, users, emojis, LocalLang.current).ifBlank {
                            tr("friends.attachment_preview", "n" to m.attachments.size)
                        }
                        Text(
                            preview,
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.TextDim,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Icon(Icons.Default.PushPin, contentDescription = null, tint = SiowColors.Accent2, modifier = Modifier.size(16.dp))
                }
            }
        }
    }
}

@Composable
private fun SearchSheetContent(
    store: Store,
    channel: SiowChannel,
    users: Map<String, UserBrief>,
    emojis: Map<String, CustomEmoji>,
    onJump: (SearchHit) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val lang = LocalLang.current
    var query by remember { mutableStateOf("") }
    var everywhere by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var searched by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var results by remember { mutableStateOf<List<SearchHit>>(emptyList()) }

    fun runSearch() {
        val q = query.trim()
        if (q.isEmpty() || loading) return
        loading = true
        error = null
        scope.launch {
            try {
                results = store.searchMessages(q, if (everywhere) null else channel.id)
                searched = true
            } catch (e: Throwable) {
                error = store.errorText(e)
                results = emptyList()
                searched = true
            }
            loading = false
        }
    }

    Column(Modifier.fillMaxWidth().imePadding()) {
        SiowField(
            value = query,
            onValueChange = { query = it.take(120) },
            placeholder = tr("chat.search_placeholder"),
            leadingIcon = { Icon(Icons.Default.Search, null, tint = SiowColors.Muted, modifier = Modifier.size(19.dp)) },
            trailingIcon = if (query.isNotEmpty()) {
                {
                    IconButton(onClick = { query = "" }) {
                        Icon(Icons.Default.Close, contentDescription = tr("clear"), tint = SiowColors.Muted, modifier = Modifier.size(18.dp))
                    }
                }
            } else null,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = { runSearch() }),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            shape = RoundedCornerShape(50),
        )
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            ScopeChip(tr("chat.search_in_channel", "name" to channel.name), selected = !everywhere) { everywhere = false }
            ScopeChip(tr("chat.search_everywhere"), selected = everywhere) { everywhere = true }
        }
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            SiowButton(
                text = tr("search"),
                onClick = { runSearch() },
                enabled = query.trim().isNotEmpty() && !loading,
                loading = loading,
                modifier = Modifier.weight(1f),
            )
        }
        Spacer(Modifier.height(8.dp))
        when {
            loading -> LoadingState(tr("loading"))
            error != null -> InlineError(error ?: tr("err_generic"), Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
            searched && results.isEmpty() -> Text(
                tr("chat.search_empty"),
                style = MaterialTheme.typography.bodyMedium,
                color = SiowColors.Muted,
                modifier = Modifier.fillMaxWidth().padding(20.dp),
            )
            results.isNotEmpty() -> LazyColumn(Modifier.fillMaxWidth().heightIn(max = 380.dp)) {
                items(results, key = { it.id }) { hit ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { onJump(hit) }
                            .padding(horizontal = 20.dp, vertical = 10.dp),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                hit.user.displayName.ifBlank { hit.user.username },
                                style = MaterialTheme.typography.labelLarge,
                                color = SiowColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            Text(
                                "#${hit.channelName.ifBlank { hit.channelId.take(6) }}",
                                style = MaterialTheme.typography.labelSmall,
                                color = SiowColors.Accent2,
                                maxLines = 1,
                            )
                            Text(Fmt.timeShort(hit.createdAt), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted, maxLines = 1)
                            Spacer(Modifier.weight(1f))
                            Text(tr("chat.jump"), style = MaterialTheme.typography.labelSmall, color = SiowColors.Accent2, fontWeight = FontWeight.SemiBold)
                        }
                        val text = plainContent(hit.snippet.ifBlank { hit.content }, users, emojis, lang)
                        Text(
                            text,
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.TextDim,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(top = 2.dp),
                        )
                    }
                }
            }
            else -> Text(
                tr("chat.search_hint"),
                style = MaterialTheme.typography.bodySmall,
                color = SiowColors.Muted,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp),
            )
        }
        Spacer(Modifier.height(8.dp))
    }
}

@Composable
private fun ScopeChip(text: String, selected: Boolean, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(50),
        color = if (selected) SiowColors.Accent else SiowColors.Surface2,
        contentColor = if (selected) SiowColors.AccentInk else SiowColors.TextDim,
        border = BorderStroke(1.dp, if (selected) Color.Transparent else SiowColors.OutlineSoft),
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .clickable(onClick = onClick),
    ) {
        Text(
            text,
            style = MaterialTheme.typography.labelMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
        )
    }
}

@Composable
private fun EditChannelDialog(
    store: Store,
    channel: SiowChannel,
    onDismiss: () -> Unit,
    onSaved: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var name by remember(channel.id) { mutableStateOf(channel.name) }
    var topic by remember(channel.id) { mutableStateOf(channel.topic.orEmpty()) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        containerColor = SiowColors.Surface,
        titleContentColor = SiowColors.Text,
        textContentColor = SiowColors.TextDim,
        shape = RoundedCornerShape(20.dp),
        title = { Text(tr("chats.edit_channel"), style = MaterialTheme.typography.titleLarge) },
        text = {
            Column {
                SiowField(
                    value = name,
                    onValueChange = { name = it.take(48) },
                    label = tr("chats.channel_name"),
                    enabled = !busy,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (channel.isText) {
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
            TextButton(
                onClick = {
                    if (busy) return@TextButton
                    busy = true
                    error = null
                    scope.launch {
                        try {
                            val patch = JSONObject().put("name", name.trim())
                            if (channel.isText) patch.put("topic", topic.trim())
                            store.updateChannel(channel.id, patch)
                            store.toast(ToastKind.OK, store.str("chats.channel_updated"))
                            busy = false
                            onSaved()
                        } catch (e: Throwable) {
                            busy = false
                            error = store.errorText(e)
                        }
                    }
                },
                enabled = !busy && name.trim().isNotEmpty(),
            ) {
                if (busy) {
                    CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                }
                Text(
                    tr("save"),
                    color = if (!busy && name.trim().isNotEmpty()) SiowColors.Accent else SiowColors.Muted,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !busy) { Text(tr("cancel"), color = SiowColors.TextDim) }
        },
    )
}
