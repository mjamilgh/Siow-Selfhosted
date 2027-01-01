package com.siow.mobile.ui

import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Reply
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AttachFile
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.EmojiEmotions
import androidx.compose.material.icons.filled.GifBox
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.InsertDriveFile
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.siow.mobile.data.AppState
import com.siow.mobile.data.Attachment
import com.siow.mobile.data.CustomEmoji
import com.siow.mobile.data.ReplyPreview
import com.siow.mobile.data.Store
import com.siow.mobile.data.ToastKind
import com.siow.mobile.data.User
import com.siow.mobile.data.UserBrief
import com.siow.mobile.util.Files
import com.siow.mobile.util.Fmt
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

private const val MAX_ATTACHMENTS = 10
private const val MAX_TEXT = 4000

private val mentionTokenRegex = Regex("(?<![A-Za-z0-9_.@-])@([A-Za-z0-9_.-]{3,24})")
private val structuredMentionRegex = Regex("<@([A-Za-z0-9_-]{1,64})>")
private val validUsernameRegex = Regex("[A-Za-z0-9_.-]{3,24}")

/** Converts `@username` tokens that match mentionable members into structured `<@id>` tokens. */
fun resolveMentionsForSend(text: String, candidates: List<User>): String {
    if (!text.contains('@') || candidates.isEmpty()) return text
    val byName = candidates.associateBy { it.username.lowercase() }
    return mentionTokenRegex.replace(text) { m ->
        val raw = m.groupValues[1]
        val trimmed = raw.trimEnd('.')
        val suffix = raw.substring(trimmed.length)
        val user = byName[trimmed.lowercase()]
        if (user != null) "<@${user.id}>$suffix" else m.value
    }
}

/** Converts structured `<@id>` mention tokens back into editable `@username` text. */
fun toEditableMentionText(content: String, users: List<UserBrief>): String {
    if (!content.contains("<@")) return content
    val byId = users.associateBy { it.id }
    return structuredMentionRegex.replace(content) { m ->
        val u = byId[m.groupValues[1]]
        if (u != null && validUsernameRegex.matches(u.username)) "@${u.username}" else m.value
    }
}

private data class UploadItem(
    val id: String,
    val name: String,
    val progress: Float = 0f,
    val failed: Boolean = false,
    val error: String? = null,
)

private data class MentionState(val start: Int, val query: String)

private fun findMentionQuery(text: String): MentionState? {
    val at = text.lastIndexOf('@')
    if (at < 0) return null
    if (at > 0) {
        val before = text[at - 1]
        if (!(before.isWhitespace() || before in "([{<\"'")) return null
    }
    val after = text.substring(at + 1)
    if (after.length > 32) return null
    if (after.any { it == '@' || it == '\n' || it == '\t' || it == ' ' }) return null
    if (!after.all { it.isLetterOrDigit() || it == '_' || it == '-' || it == '.' }) return null
    return MentionState(at, after)
}

private fun filterMentions(candidates: List<User>, query: String, myId: String?): List<User> {
    val q = query.lowercase()
    return candidates.asSequence()
        .filter { it.id != myId && it.id != "siow-music-bot" && !it.banned && !it.kicked }
        .filter {
            q.isEmpty() || it.username.lowercase().startsWith(q) ||
                it.displayName.lowercase().contains(q) ||
                it.displayName.lowercase().split(' ').any { w -> w.startsWith(q) }
        }
        .sortedWith(compareByDescending<User> { it.online }.thenBy { (it.displayName.ifBlank { it.username }).lowercase() })
        .take(8)
        .toList()
}

@Composable
fun SiowComposer(
    store: Store,
    state: AppState,
    placeholder: String,
    disabledReason: String? = null,
    editSeed: Pair<Long, String>? = null,
    replyTo: ReplyPreview? = null,
    replyName: String? = null,
    showGif: Boolean = true,
    allowMusicCommands: Boolean = false,
    musicAllowed: Boolean = false,
    mentionCandidates: List<User> = emptyList(),
    onSend: (text: String, attachments: List<Attachment>) -> Unit,
    onSendCommand: ((String) -> Unit)? = null,
    onCancelEdit: () -> Unit = {},
    onCancelReply: () -> Unit = {},
    onTyping: () -> Unit = {},
    onStopTyping: () -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lang = LocalLang.current
    val mainHandler = remember { Handler(Looper.getMainLooper()) }

    var text by rememberSaveable { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<Attachment>>(emptyList()) }
    var uploads by remember { mutableStateOf<List<UploadItem>>(emptyList()) }
    var sheet by remember { mutableStateOf<String?>(null) }
    var lastEditId by remember { mutableStateOf<Long?>(null) }

    val isEditing = editSeed != null
    LaunchedEffect(editSeed?.first) {
        if (editSeed != null) {
            if (lastEditId != editSeed.first) {
                text = editSeed.second
                attachments = emptyList()
                uploads = emptyList()
                lastEditId = editSeed.first
            }
        } else if (lastEditId != null) {
            text = ""
            attachments = emptyList()
            lastEditId = null
        }
    }
    DisposableEffect(Unit) {
        onDispose { onStopTyping() }
    }

    fun handlePicked(uri: Uri?) {
        if (uri == null) return
        if (attachments.size + uploads.count { !it.failed } >= MAX_ATTACHMENTS) {
            store.toast(ToastKind.ERROR, store.str("chat.attach") + ": " + MAX_ATTACHMENTS)
            return
        }
        val id = UUID.randomUUID().toString()
        uploads = uploads + UploadItem(id = id, name = "…")
        scope.launch {
            val picked = try {
                withContext(Dispatchers.IO) { Files.copyUriToCache(context, uri) }
            } catch (e: Throwable) {
                uploads = uploads.map { if (it.id == id) it.copy(name = e.message ?: "file", failed = true, error = store.errorText(e)) else it }
                return@launch
            }
            val maxBytes = state.server?.maxUploadBytes ?: 0L
            if (maxBytes > 0 && picked.size > maxBytes) {
                val msg = store.str("err_file_too_large") + " (" + Fmt.bytes(maxBytes) + ")"
                uploads = uploads.map { if (it.id == id) it.copy(name = picked.name, failed = true, error = msg) else it }
                store.toast(ToastKind.ERROR, msg)
                return@launch
            }
            uploads = uploads.map { if (it.id == id) it.copy(name = picked.name) else it }
            var lastPct = -1
            try {
                val att = store.uploadFile(picked) { loaded, total ->
                    val pct = if (total > 0) ((loaded * 100) / total).toInt().coerceIn(0, 100) else 0
                    if (pct != lastPct) {
                        lastPct = pct
                        val p = pct / 100f
                        mainHandler.post {
                            uploads = uploads.map { if (it.id == id) it.copy(progress = p) else it }
                        }
                    }
                }
                uploads = uploads.filterNot { it.id == id }
                attachments = (attachments + att).take(MAX_ATTACHMENTS)
            } catch (e: Throwable) {
                val msg = store.errorText(e)
                uploads = uploads.map { if (it.id == id) it.copy(failed = true, error = msg) else it }
            }
        }
    }

    val mediaPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> handlePicked(uri) }
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri -> handlePicked(uri) }

    val trimmed = text.trim()
    val isCommand = allowMusicCommands && !isEditing && trimmed.startsWith("/")
    val uploading = uploads.any { !it.failed }
    val tooLong = text.length > MAX_TEXT

    fun submit() {
        if (disabledReason != null) return
        if (isEditing) {
            if (trimmed.isEmpty()) return
            onSend(trimmed, emptyList())
            return
        }
        if (isCommand) {
            if (!musicAllowed || trimmed.isEmpty()) return
            onSendCommand?.invoke(trimmed)
            text = ""
            onStopTyping()
            return
        }
        if (uploading) return
        if (trimmed.isEmpty() && attachments.isEmpty()) return
        onSend(trimmed, attachments)
        text = ""
        attachments = emptyList()
        onStopTyping()
    }

    fun updateText(v: String) {
        val clipped = if (v.length > MAX_TEXT) v.take(MAX_TEXT) else v
        if (clipped == text) return
        text = clipped
        if (isEditing) return
        val t = clipped.trim()
        if (t.isNotEmpty() && !(allowMusicCommands && t.startsWith("/"))) onTyping() else onStopTyping()
    }

    fun insertAtEnd(s: String) {
        val cur = text
        val needsSpace = cur.isNotEmpty() && !cur.endsWith(" ") && !cur.endsWith("\n")
        updateText(cur + (if (needsSpace) " " else "") + s)
    }

    val mention: MentionState? = if (!isEditing && !isCommand && mentionCandidates.isNotEmpty()) findMentionQuery(text) else null
    val mentionList = if (mention != null) filterMentions(mentionCandidates, mention.query, state.me?.id) else emptyList()
    val canSubmit = when {
        disabledReason != null -> false
        isEditing -> trimmed.isNotEmpty() && !tooLong
        isCommand -> musicAllowed && trimmed.length > 1
        else -> !uploading && (trimmed.isNotEmpty() || attachments.isNotEmpty()) && !tooLong
    }

    Surface(color = SiowColors.Surface, contentColor = SiowColors.Text, tonalElevation = 0.dp) {
        Column(Modifier.fillMaxWidth()) {
            androidx.compose.material3.HorizontalDivider(color = SiowColors.OutlineSoft, thickness = 1.dp)
            // Edit / reply banner
            if (isEditing) {
                ComposerBanner(
                    icon = { Icon(Icons.Default.Close, null, tint = SiowColors.Accent2, modifier = Modifier.size(18.dp)) },
                    title = tr("chat.edit_placeholder"),
                    body = null,
                    onClose = onCancelEdit,
                )
            } else if (replyTo != null) {
                val name = replyName ?: replyTo.user.displayName.ifBlank { replyTo.user.username }
                ComposerBanner(
                    icon = { Icon(Icons.AutoMirrored.Filled.Reply, null, tint = SiowColors.Accent2, modifier = Modifier.size(18.dp)) },
                    title = tr("chat.replying_to", "name" to name),
                    body = replyPreviewText(replyTo),
                    onClose = onCancelReply,
                )
            }

            // Disabled reason (no permission / blocked)
            if (disabledReason != null) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Default.Close, contentDescription = null, tint = SiowColors.Muted, modifier = Modifier.size(16.dp))
                    Text(disabledReason, style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
                }
                return@Column
            }

            // Mention suggestions
            if (mentionList.isNotEmpty() && mention != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    for (u in mentionList) {
                        Surface(
                            shape = RoundedCornerShape(50),
                            color = SiowColors.Surface2,
                            contentColor = SiowColors.Text,
                            modifier = Modifier.clickable {
                                val start = mention.start.coerceIn(0, text.length)
                                updateText(text.substring(0, start) + "@${u.username} ")
                            },
                        ) {
                            Row(
                                modifier = Modifier.padding(start = 4.dp, end = 10.dp, top = 3.dp, bottom = 3.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                SiowAvatar(
                                    initials = u.brief.initials,
                                    colorHex = u.avatarColor,
                                    accentHex = u.accentColor,
                                    avatarUrl = u.avatarUrl,
                                    size = 24.dp,
                                    presence = PresenceInfo(u.online, u.presence),
                                )
                                Text(
                                    atHandle(u.username),
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    maxLines = 1,
                                )
                                if (u.displayName.isNotBlank() && u.displayName != u.username) {
                                    Text(
                                        u.displayName,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = SiowColors.Muted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Uploads + attachments chips
            if (attachments.isNotEmpty() || uploads.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    for (u in uploads) {
                        val bg = if (u.failed) SiowColors.Danger.copy(alpha = 0.16f) else SiowColors.Surface2
                        Surface(shape = RoundedCornerShape(12.dp), color = bg, contentColor = SiowColors.Text) {
                            Row(
                                modifier = Modifier.padding(start = 10.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                if (u.failed) {
                                    Icon(Icons.Default.Close, contentDescription = null, tint = SiowColors.Danger, modifier = Modifier.size(16.dp))
                                } else {
                                    CircularProgressIndicator(
                                        progress = { u.progress },
                                        color = SiowColors.Accent,
                                        trackColor = SiowColors.Surface3,
                                        strokeWidth = 2.dp,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                                Column {
                                    Text(
                                        u.name,
                                        style = MaterialTheme.typography.labelMedium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.width(110.dp),
                                    )
                                    Text(
                                        if (u.failed) (u.error ?: tr("chat.upload_failed"))
                                        else "${tr("chat.uploading")} ${(u.progress * 100).toInt()}%",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (u.failed) SiowColors.Danger else SiowColors.Muted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.width(110.dp),
                                    )
                                }
                                IconButton(
                                    onClick = { uploads = uploads.filterNot { it.id == u.id } },
                                    modifier = Modifier.size(28.dp),
                                ) {
                                    Icon(Icons.Default.Close, contentDescription = tr("chat.remove_attachment"), tint = SiowColors.Muted, modifier = Modifier.size(15.dp))
                                }
                            }
                        }
                    }
                    for (att in attachments) {
                        Surface(shape = RoundedCornerShape(12.dp), color = SiowColors.Surface2, contentColor = SiowColors.Text) {
                            Row(
                                modifier = Modifier.padding(start = 10.dp, end = 2.dp, top = 6.dp, bottom = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    when {
                                        att.isImage || att.isGif -> Icons.Default.Image
                                        att.isVideo -> Icons.Default.PlayArrow
                                        att.isAudio -> Icons.Default.MusicNote
                                        else -> Icons.Default.InsertDriveFile
                                    },
                                    contentDescription = null,
                                    tint = SiowColors.Accent2,
                                    modifier = Modifier.size(17.dp),
                                )
                                Column {
                                    Text(
                                        att.filename,
                                        style = MaterialTheme.typography.labelMedium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.width(110.dp),
                                    )
                                    Text(
                                        Fmt.bytes(att.size),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = SiowColors.Muted,
                                        maxLines = 1,
                                    )
                                }
                                IconButton(
                                    onClick = { attachments = attachments.filterNot { it.id == att.id } },
                                    modifier = Modifier.size(28.dp),
                                ) {
                                    Icon(Icons.Default.Close, contentDescription = tr("chat.remove_attachment"), tint = SiowColors.Muted, modifier = Modifier.size(15.dp))
                                }
                            }
                        }
                    }
                }
            }

            // Command hint
            if (isCommand) {
                val (hint, color) = when {
                    !musicAllowed -> tr("music.permission_denied") to SiowColors.Danger
                    else -> tr("chat.music_hint") to SiowColors.Accent2
                }
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(Icons.Default.MusicNote, contentDescription = null, tint = color, modifier = Modifier.size(15.dp))
                    Text(hint, style = MaterialTheme.typography.labelSmall, color = color, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
            }

            // Input row
            Row(
                modifier = Modifier.fillMaxWidth().padding(start = 6.dp, end = 8.dp, top = 6.dp, bottom = 8.dp),
                verticalAlignment = Alignment.Bottom,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                IconButton(onClick = { sheet = "attach" }, modifier = Modifier.size(44.dp)) {
                    Icon(Icons.Default.AttachFile, contentDescription = tr("chat.attach"), tint = SiowColors.TextDim, modifier = Modifier.size(22.dp))
                }
                Surface(
                    shape = RoundedCornerShape(22.dp),
                    color = SiowColors.Surface2,
                    modifier = Modifier.weight(1f).border(1.dp, if (isCommand) SiowColors.Accent.copy(alpha = 0.55f) else SiowColors.Outline, RoundedCornerShape(22.dp)),
                ) {
                    Box(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 11.dp).heightIn(min = 22.dp),
                        contentAlignment = Alignment.CenterStart,
                    ) {
                        if (text.isEmpty()) {
                            Text(
                                placeholder,
                                style = MaterialTheme.typography.bodyMedium,
                                color = SiowColors.Muted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        BasicTextField(
                            value = text,
                            onValueChange = { updateText(it) },
                            textStyle = MaterialTheme.typography.bodyMedium.copy(color = SiowColors.Text),
                            cursorBrush = SolidColor(SiowColors.Accent),
                            maxLines = 6,
                            keyboardOptions = KeyboardOptions(capitalization = if (isCommand) KeyboardCapitalization.None else KeyboardCapitalization.Sentences),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
                if (showGif && text.isEmpty()) {
                    IconButton(onClick = { sheet = "gif" }, modifier = Modifier.size(44.dp)) {
                        Icon(Icons.Default.GifBox, contentDescription = tr("chat.gif"), tint = SiowColors.TextDim, modifier = Modifier.size(22.dp))
                    }
                }
                IconButton(onClick = { sheet = "emoji" }, modifier = Modifier.size(44.dp)) {
                    Icon(Icons.Default.EmojiEmotions, contentDescription = tr("chat.emoji"), tint = SiowColors.TextDim, modifier = Modifier.size(22.dp))
                }
                val sendBg = if (canSubmit) SiowColors.Accent else SiowColors.Surface3
                Box(
                    modifier = Modifier
                        .padding(start = 2.dp, bottom = 1.dp)
                        .size(44.dp)
                        .clip(CircleShape)
                        .background(sendBg)
                        .then(
                            if (canSubmit) Modifier.border(1.dp, SiowColors.Accent.copy(alpha = 0.5f), CircleShape) else Modifier
                        )
                        .clickable(enabled = canSubmit) { submit() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        Icons.AutoMirrored.Filled.Send,
                        contentDescription = if (isEditing) tr("chat.save") else tr("send"),
                        tint = if (canSubmit) SiowColors.AccentInk else SiowColors.Muted,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        }
    }

    when (sheet) {
        "attach" -> SiowSheet(title = tr("chat.attach"), onDismiss = { sheet = null }) {
            AttachOption(
                icon = Icons.Default.Image,
                title = tr("chat.attach_photo"),
                subtitle = tr("chat.attach_photo_desc"),
                onClick = {
                    sheet = null
                    try {
                        mediaPicker.launch(arrayOf("image/*", "video/*"))
                    } catch (e: Throwable) {
                        store.toast(ToastKind.ERROR, store.errorText(e))
                    }
                },
            )
            AttachOption(
                icon = Icons.Default.InsertDriveFile,
                title = tr("chat.attach_file"),
                subtitle = tr("chat.attach_file_desc"),
                onClick = {
                    sheet = null
                    try {
                        filePicker.launch(arrayOf("*/*"))
                    } catch (e: Throwable) {
                        store.toast(ToastKind.ERROR, store.errorText(e))
                    }
                },
            )
            if (showGif) {
                AttachOption(
                    icon = Icons.Default.GifBox,
                    title = tr("chat.gif"),
                    subtitle = tr("chat.gif_desc"),
                    onClick = {
                        sheet = null
                        if (state.gifConfigured) sheet = "gif" else store.toast(ToastKind.INFO, store.str("gif.unavailable"))
                    },
                )
            }
            Spacer(Modifier.height(10.dp))
        }
        "emoji" -> SiowSheet(title = tr("emoji.title"), onDismiss = { sheet = null }) {
            EmojiPickerContent(
                store = store,
                state = state,
                reactionMode = false,
                onPick = { picked ->
                    insertAtEnd(picked)
                },
            )
        }
        "gif" -> SiowSheet(title = tr("gif.title"), onDismiss = { sheet = null }) {
            GifPickerContent(
                store = store,
                state = state,
                onPick = { att ->
                    attachments = (attachments + att).take(MAX_ATTACHMENTS)
                    sheet = null
                },
            )
        }
    }
}

@Composable
private fun AttachOption(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    title: String,
    subtitle: String?,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 58.dp)
            .clickable(onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(42.dp)
                .clip(RoundedCornerShape(13.dp))
                .background(SiowColors.Accent.copy(alpha = 0.12f)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(icon, contentDescription = null, tint = SiowColors.Accent, modifier = Modifier.size(21.dp))
        }
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            if (!subtitle.isNullOrBlank()) {
                Text(subtitle, style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
            }
        }
    }
}

@Composable
private fun ComposerBanner(
    icon: @Composable () -> Unit,
    title: String,
    body: String?,
    onClose: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .background(SiowColors.Surface2)
            .padding(start = 14.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        icon()
        Column(Modifier.weight(1f)) {
            Text(
                title,
                style = MaterialTheme.typography.labelMedium,
                color = SiowColors.Accent2,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!body.isNullOrBlank()) {
                Text(
                    body,
                    style = MaterialTheme.typography.bodySmall,
                    color = SiowColors.Muted,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        IconButton(onClick = onClose, modifier = Modifier.size(40.dp)) {
            Icon(Icons.Default.Close, contentDescription = tr("close"), tint = SiowColors.Muted, modifier = Modifier.size(18.dp))
        }
    }
}

/** Short single-line preview of a replied-to message. */
@Composable
fun replyPreviewText(r: ReplyPreview): String {
    if (r.deleted) return tr("chat.deleted_message")
    if (r.content.isNotBlank()) return r.content.replace(Regex("\\s+"), " ").trim()
    if (r.attachments.isNotEmpty()) return tr("friends.attachment_preview", "n" to r.attachments.size)
    return ""
}
