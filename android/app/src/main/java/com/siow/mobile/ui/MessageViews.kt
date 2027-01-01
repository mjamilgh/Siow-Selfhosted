package com.siow.mobile.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.runtime.collectAsState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AudioFile
import androidx.compose.material.icons.filled.Cancel
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.GifBox
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.InsertDriveFile
import androidx.compose.material.icons.filled.Movie
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.VolumeUp
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.ui.PlayerView
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.siow.mobile.data.Attachment
import com.siow.mobile.data.CustomEmoji
import com.siow.mobile.data.GifResult
import com.siow.mobile.data.Store
import com.siow.mobile.data.UserBrief
import com.siow.mobile.util.Fmt
import com.siow.mobile.util.TextTokens
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// ------------------------------------------------------------------ rich text

/**
 * Renders message content with `<@id>` mention chips and `<ce:id>` custom emoji
 * inline images. Plain `@username` tokens stay plain text (the server already
 * resolves them into mentioned_user_ids for notifications).
 */
@Composable
fun MessageText(
    text: String,
    store: Store,
    users: Map<String, UserBrief>,
    emojis: Map<String, CustomEmoji>,
    onMentionClick: (String) -> Unit,
    modifier: Modifier = Modifier,
    color: Color = SiowColors.Text,
    mentionBg: Color = SiowColors.Accent.copy(alpha = 0.22f),
) {
    if (text.isEmpty()) return
    val lang = LocalLang.current
    val tokens = remember(text) { TextTokens.parse(text) }
    val inline = HashMap<String, androidx.compose.foundation.text.InlineTextContent>()
    val annotated = buildAnnotatedString {
        for (t in tokens) {
            when (t) {
                is TextTokens.Token.Plain -> append(t.text)
                is TextTokens.Token.Mention -> {
                    val user = users[t.userId]
                    val label = if (user != null) "\u2066@${user.displayName.ifEmpty { user.username }}\u2069" else tr("chat.mention_unknown")
                    val style = SpanStyle(color = Color(0xFFF6D8A6), fontWeight = FontWeight.SemiBold, background = mentionBg)
                    val tag = "mention:${t.userId}"
                    withLink(LinkAnnotation.Clickable(tag, TextLinkStyles(style)) { onMentionClick(t.userId) }) {
                        append(label)
                    }
                }
                is TextTokens.Token.Emoji -> {
                    val e = emojis[t.emojiId]
                    if (e != null) {
                        val id = "ce:${e.id}"
                        inline[id] = androidx.compose.foundation.text.InlineTextContent(
                            placeholder = androidx.compose.ui.text.Placeholder(
                                width = 21.sp,
                                height = 21.sp,
                                placeholderVerticalAlign = androidx.compose.ui.text.PlaceholderVerticalAlign.Center,
                            ),
                            children = {
                                val url = store.fileUrl(e.url)
                                Box(Modifier.fillMaxSize().padding(1.dp), contentAlignment = Alignment.Center) {
                                    if (url != null) {
                                        AsyncImage(
                                            model = ImageRequest.Builder(LocalContext.current).data(url).crossfade(true).build(),
                                            contentDescription = ":${e.shortcode}:",
                                            contentScale = ContentScale.Fit,
                                            modifier = Modifier.fillMaxSize(),
                                        )
                                    } else {
                                        Text(":${e.shortcode}:", fontSize = 11.sp, color = SiowColors.Accent2, maxLines = 1)
                                    }
                                }
                            },
                        )
                        appendInlineContent(id, ":${e.shortcode}:")
                    } else {
                        append(tr("chat.emoji_unavailable"))
                    }
                }
            }
        }
    }
    androidx.compose.foundation.text.BasicText(
        text = annotated,
        modifier = modifier,
        style = MaterialTheme.typography.bodyMedium.copy(color = color),
        inlineContent = inline,
    )
}

// ------------------------------------------------------------------ downloads

@Composable
fun DownloadChip(store: Store, att: Attachment, modifier: Modifier = Modifier) {
    val states by store.downloads.states.collectAsStateSafe()
    val st = states[att.id]
    val lang = LocalLang.current
    val running = st?.running == true
    val done = st?.savedName != null
    val failed = st?.error != null && !running
    val pct = if (st != null && st.total > 0) ((st.loaded * 100) / st.total).toInt().coerceIn(0, 100) else null

    fun start() {
        store.downloads.download(att) { ok, err ->
            if (ok) {
                store.toast(com.siow.mobile.data.ToastKind.OK, com.siow.mobile.util.Strings.t(lang, "chat.downloaded"))
            } else if (err != "@err_cancelled") {
                store.toast(com.siow.mobile.data.ToastKind.ERROR, downloadErrorText(store, lang, err))
            }
        }
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = SiowColors.Surface2,
        contentColor = SiowColors.Text,
        modifier = modifier,
    ) {
        Row(
            modifier = Modifier
                .clickable(enabled = !running) {
                    if (running) store.downloads.cancel(att.id) else start()
                }
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            when {
                running -> CircularProgressIndicator(
                    progress = { (pct ?: 0) / 100f },
                    color = SiowColors.Accent,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(18.dp),
                )
                done -> Icon(Icons.Default.Check, null, tint = SiowColors.Success, modifier = Modifier.size(18.dp))
                failed -> Icon(Icons.Default.Download, null, tint = SiowColors.Danger, modifier = Modifier.size(18.dp))
                else -> Icon(Icons.Default.Download, null, tint = SiowColors.Accent2, modifier = Modifier.size(18.dp))
            }
            Column(Modifier.weight(1f, fill = false)) {
                Text(
                    when {
                        running && pct != null -> tr("chat.downloading") + " $pct%"
                        running -> tr("chat.downloading")
                        done -> tr("chat.downloaded")
                        failed -> downloadErrorText(store, lang, st?.error)
                        else -> tr("chat.download")
                    },
                    style = MaterialTheme.typography.labelMedium,
                    color = if (failed) SiowColors.Danger else SiowColors.Text,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (running) {
                    Text(
                        "${Fmt.bytes(st?.loaded ?: 0)} / ${Fmt.bytes(st?.total ?: att.size)}",
                        style = MaterialTheme.typography.labelSmall,
                        color = SiowColors.Muted,
                    )
                }
            }
            if (running) {
                Icon(Icons.Default.Cancel, contentDescription = tr("chat.download_cancel"), tint = SiowColors.Muted, modifier = Modifier.size(17.dp))
            }
        }
    }
}

fun downloadErrorText(store: Store, lang: String, err: String?): String {
    val e = err?.trim().orEmpty()
    if (e.isEmpty()) return com.siow.mobile.util.Strings.t(lang, "chat.download_failed")
    if (e.startsWith("@")) {
        val key = e.removePrefix("@")
        val known = com.siow.mobile.util.Strings.t(lang, key)
        return if (known != key) known else com.siow.mobile.util.Strings.t(lang, "chat.download_failed")
    }
    return com.siow.mobile.util.Strings.t(lang, "chat.download_failed") + ": " + e
}

@Composable
private fun <T> kotlinx.coroutines.flow.StateFlow<T>.collectAsStateSafe(): androidx.compose.runtime.State<T> =
    this.collectAsState()

// ------------------------------------------------------------------ attachments

@Composable
fun AttachmentGrid(store: Store, attachments: List<Attachment>, modifier: Modifier = Modifier, onImageClick: ((Attachment) -> Unit)? = null) {
    if (attachments.isEmpty()) return
    var viewer by remember { mutableStateOf<Attachment?>(null) }
    var video by remember { mutableStateOf<Attachment?>(null) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (att in attachments) {
            when {
                att.isGif || (att.isImage && !att.isSvg) -> {
                    val url = remember(att.url) { store.fileUrl(att.url) }
                    Box(
                        Modifier
                            .widthIn(max = 300.dp)
                            .fillMaxWidth(0.82f)
                            .heightIn(min = 120.dp, max = 260.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(SiowColors.Surface2)
                            .clickable { if (onImageClick != null) onImageClick(att) else viewer = att },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (url != null) {
                            AsyncImage(
                                model = ImageRequest.Builder(LocalContext.current).data(url).crossfade(true).build(),
                                contentDescription = att.filename,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp, max = 260.dp),
                            )
                        } else {
                            Text(tr("attach.image_type"), color = SiowColors.Muted, style = MaterialTheme.typography.labelMedium)
                        }
                        if (att.isGif) {
                            Pill("GIF", SiowColors.Accent, Modifier.align(Alignment.BottomStart).padding(8.dp), filled = true)
                        }
                    }
                }
                att.isVideo -> {
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = SiowColors.Surface2,
                        modifier = Modifier
                            .widthIn(max = 300.dp)
                            .fillMaxWidth(0.82f)
                            .clickable { video = att },
                    ) {
                        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Box(
                                Modifier
                                    .size(42.dp)
                                    .clip(CircleShape)
                                    .background(SiowColors.Accent.copy(alpha = 0.22f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(Icons.Default.PlayArrow, contentDescription = tr("chat.play"), tint = SiowColors.Accent, modifier = Modifier.size(26.dp))
                            }
                            Column(Modifier.weight(1f)) {
                                Text(tr("chat.video"), style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                Text(
                                    "${att.filename} • ${Fmt.bytes(att.size)}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = SiowColors.Muted,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
                att.isAudio -> AudioPlayerBar(store, att)
                else -> FileAttachmentRow(store, att)
            }
        }
    }
    viewer?.let { att ->
        ImageViewerDialog(store, att) { viewer = null }
    }
    video?.let { att ->
        VideoPlayerDialog(store, att) { video = null }
    }
}

@Composable
private fun FileAttachmentRow(store: Store, att: Attachment) {
    val icon: ImageVector = when {
        att.isSvg || att.mime.startsWith("image/") -> Icons.Default.Image
        else -> Icons.Default.InsertDriveFile
    }
    Surface(shape = RoundedCornerShape(14.dp), color = SiowColors.Surface2, modifier = Modifier.widthIn(max = 320.dp).fillMaxWidth(0.86f)) {
        Column(Modifier.padding(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    Modifier
                        .size(40.dp)
                        .clip(RoundedCornerShape(12.dp))
                        .background(SiowColors.Surface3),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(icon, contentDescription = null, tint = SiowColors.Accent2, modifier = Modifier.size(21.dp))
                }
                Column(Modifier.weight(1f)) {
                    Text(att.filename, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(Fmt.bytes(att.size), style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
                }
            }
            Spacer(Modifier.height(8.dp))
            DownloadChip(store, att, Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun AudioPlayerBar(store: Store, att: Attachment) {
    val context = LocalContext.current
    val url = remember(att.url) { store.fileUrl(att.url) }
    var player by remember { mutableStateOf<ExoPlayer?>(null) }
    var playing by remember { mutableStateOf(false) }
    var position by remember { mutableLongStateOf(0L) }
    var duration by remember { mutableLongStateOf(0L) }
    var error by remember { mutableStateOf<String?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            try {
                player?.release()
            } catch (_: Throwable) {
            }
            player = null
        }
    }
    LaunchedEffect(player, playing) {
        val p = player ?: return@LaunchedEffect
        while (true) {
            position = p.currentPosition.coerceAtLeast(0L)
            val d = p.duration
            if (d > 0 && d != C.TIME_UNSET) duration = d
            delay(250)
        }
    }

    fun toggle() {
        val u = url ?: return
        var p = player
        if (p == null) {
            val exo = ExoPlayer.Builder(context).build()
            exo.setAudioAttributes(
                AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MUSIC).build(),
                true,
            )
            exo.setHandleAudioBecomingNoisy(true)
            exo.addListener(object : Player.Listener {
                override fun onPlaybackStateChanged(state: Int) {
                    if (state == Player.STATE_READY) {
                        val d = exo.duration
                        if (d > 0 && d != C.TIME_UNSET) duration = d
                    }
                    if (state == Player.STATE_ENDED) {
                        playing = false
                        position = 0L
                        exo.seekTo(0L)
                    }
                }

                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    playing = isPlaying
                }

                override fun onPlayerError(err: PlaybackException) {
                    error = err.errorCodeName
                    playing = false
                }
            })
            exo.setMediaItem(MediaItem.fromUri(u))
            exo.prepare()
            player = exo
            p = exo
        }
        if (p.isPlaying) p.pause() else {
            if (error != null) {
                error = null
                p.prepare()
            }
            p.play()
        }
    }

    Surface(shape = RoundedCornerShape(14.dp), color = SiowColors.Surface2, modifier = Modifier.widthIn(max = 320.dp).fillMaxWidth(0.86f)) {
        Column(Modifier.padding(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    Modifier
                        .size(42.dp)
                        .clip(CircleShape)
                        .background(SiowColors.Accent)
                        .clickable { toggle() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        if (playing) Icons.Default.Pause else Icons.Default.PlayArrow,
                        contentDescription = if (playing) tr("chat.pause") else tr("chat.play"),
                        tint = SiowColors.AccentInk,
                        modifier = Modifier.size(24.dp),
                    )
                }
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                        Icon(Icons.Default.AudioFile, null, tint = SiowColors.Accent2, modifier = Modifier.size(15.dp))
                        Text(att.filename, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    val total = if (duration > 0) duration else att.size
                    Text(
                        if (error != null) tr("chat.download_failed")
                        else "${Fmt.duration(position)} / ${if (duration > 0) Fmt.duration(duration) else tr("chat.voice_message")}",
                        style = MaterialTheme.typography.bodySmall,
                        color = if (error != null) SiowColors.Danger else SiowColors.Muted,
                        maxLines = 1,
                    )
                }
                DownloadChipSmall(store, att)
            }
            val prog = if (duration > 0) (position.toFloat() / duration.toFloat()).coerceIn(0f, 1f) else 0f
            Slider(
                value = prog,
                onValueChange = { v -> player?.let { p -> if (duration > 0) p.seekTo((v * duration).toLong()) } },
                enabled = duration > 0,
                modifier = Modifier.fillMaxWidth().height(28.dp),
                colors = SliderDefaults.colors(
                    thumbColor = SiowColors.Accent,
                    activeTrackColor = SiowColors.Accent,
                    inactiveTrackColor = SiowColors.Surface3,
                ),
            )
        }
    }
}

@Composable
private fun DownloadChipSmall(store: Store, att: Attachment) {
    val states by store.downloads.states.collectAsStateSafe()
    val st = states[att.id]
    val lang = LocalLang.current
    val running = st?.running == true
    val done = st?.savedName != null
    val icon = when {
        done -> Icons.Default.Check
        running -> Icons.Default.Close
        else -> Icons.Default.Download
    }
    val tint = when {
        done -> SiowColors.Success
        running -> SiowColors.Muted
        else -> SiowColors.TextDim
    }
    IconButton(
        onClick = {
            if (running) store.downloads.cancel(att.id)
            else if (!done) {
                store.downloads.download(att) { ok, err ->
                    if (ok) store.toast(com.siow.mobile.data.ToastKind.OK, com.siow.mobile.util.Strings.t(lang, "chat.downloaded"))
                    else if (err != "@err_cancelled") store.toast(com.siow.mobile.data.ToastKind.ERROR, downloadErrorText(store, lang, err))
                }
            }
        },
        modifier = Modifier.size(34.dp),
    ) { Icon(icon, contentDescription = tr("chat.download"), tint = tint, modifier = Modifier.size(19.dp)) }
}

// ------------------------------------------------------------------ viewers

@Composable
fun ImageViewerDialog(store: Store, att: Attachment, onDismiss: () -> Unit) {
    val url = remember(att.url) { store.fileUrl(att.url) }
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            if (url != null) {
                AsyncImage(
                    model = ImageRequest.Builder(LocalContext.current).data(url).crossfade(true).build(),
                    contentDescription = att.filename,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxSize().clickable { onDismiss() },
                )
            }
            Row(
                Modifier
                    .align(Alignment.TopEnd)
                    .padding(10.dp)
                    .background(Color(0x99000000), RoundedCornerShape(50)),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                DownloadChipSmall(store, att)
                IconButton(onClick = onDismiss) { Icon(Icons.Default.Close, contentDescription = tr("close"), tint = Color.White) }
            }
            Text(
                "${att.filename} • ${Fmt.bytes(att.size)}",
                color = Color.White.copy(alpha = 0.85f),
                style = MaterialTheme.typography.labelMedium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .background(Color(0x99000000), RoundedCornerShape(10.dp))
                    .padding(horizontal = 10.dp, vertical = 6.dp)
                    .padding(bottom = 14.dp, start = 2.dp, end = 2.dp),
            )
        }
    }
}

@Composable
fun VideoPlayerDialog(store: Store, att: Attachment, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val url = remember(att.url) { store.fileUrl(att.url) }
    var error by remember { mutableStateOf<String?>(null) }
    val exo = remember(url) {
        if (url == null) null else ExoPlayer.Builder(context).build().apply {
            setAudioAttributes(
                AudioAttributes.Builder().setUsage(C.USAGE_MEDIA).setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(),
                true,
            )
            setHandleAudioBecomingNoisy(true)
            addListener(object : Player.Listener {
                override fun onPlayerError(err: PlaybackException) {
                    error = err.errorCodeName
                }
            })
            setMediaItem(MediaItem.fromUri(url))
            prepare()
            playWhenReady = true
        }
    }
    DisposableEffect(exo) {
        onDispose {
            try {
                exo?.release()
            } catch (_: Throwable) {
            }
        }
    }
    BackHandler(onBack = onDismiss)
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Box(Modifier.fillMaxSize().background(Color.Black)) {
            if (exo != null) {
                AndroidView(
                    factory = { ctx ->
                        PlayerView(ctx).apply {
                            player = exo
                            useController = true
                            setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
                        }
                    },
                    modifier = Modifier.fillMaxSize(),
                )
            }
            Row(
                Modifier
                    .align(Alignment.TopEnd)
                    .padding(10.dp)
                    .background(Color(0x99000000), RoundedCornerShape(50)),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                DownloadChipSmall(store, att)
                IconButton(onClick = onDismiss) { Icon(Icons.Default.Close, contentDescription = tr("close"), tint = Color.White) }
            }
            val err = error
            if (err != null) {
                Text(
                    tr("chat.download_failed") + " ($err)",
                    color = Color(0xFFFFB3C1),
                    style = MaterialTheme.typography.bodyMedium,
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(20.dp)
                        .background(Color(0xAA000000), RoundedCornerShape(10.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                )
            }
        }
    }
}

// ------------------------------------------------------------------ emoji picker

@Composable
fun EmojiPickerContent(
    store: Store,
    state: com.siow.mobile.data.AppState,
    reactionMode: Boolean,
    onPick: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val lang = LocalLang.current
    var query by remember { mutableStateOf("") }
    var category by remember { mutableStateOf("smileys") }
    val custom = remember(state.emojis) { state.emojis.filter { it.enabled } }
    val q = query.trim().lowercase()
    val filtered = remember(q, category) {
        if (q.isNotEmpty()) EMOJI_DATA.filter { e ->
            e.en.contains(q, true) || e.fa.contains(q) || e.kw.contains(q, true) || e.en.lowercase().contains(q)
        } else EMOJI_DATA.filter { it.cat == category }
    }
    val customFiltered = remember(q, custom) {
        if (q.isEmpty()) custom else custom.filter { it.shortcode.lowercase().contains(q) || it.name.lowercase().contains(q) }
    }
    Column(modifier.fillMaxWidth().imePadding()) {
        SiowField(
            value = query,
            onValueChange = { query = it.take(48) },
            placeholder = tr("emoji.search"),
            leadingIcon = { Icon(Icons.Default.Search, null, tint = SiowColors.Muted, modifier = Modifier.size(19.dp)) },
            trailingIcon = if (query.isNotEmpty()) {
                { IconButton(onClick = { query = "" }) { Icon(Icons.Default.Close, null, tint = SiowColors.Muted, modifier = Modifier.size(18.dp)) } }
            } else null,
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            shape = RoundedCornerShape(50),
        )
        if (q.isEmpty()) {
            val labels = mapOf(
                "smileys" to "emoji.cat_smileys", "people" to "emoji.cat_people", "animals" to "emoji.cat_animals",
                "food" to "emoji.cat_food", "activities" to "emoji.cat_activities", "travel" to "emoji.cat_travel",
                "objects" to "emoji.cat_objects", "symbols" to "emoji.cat_symbols", "flags" to "emoji.cat_flags",
            )
            LazyRow(
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                items(EMOJI_CATEGORIES) { cat ->
                    val selected = category == cat
                    Surface(
                        shape = RoundedCornerShape(50),
                        color = if (selected) SiowColors.Accent else SiowColors.Surface2,
                        contentColor = if (selected) SiowColors.AccentInk else SiowColors.TextDim,
                        border = androidx.compose.foundation.BorderStroke(1.dp, if (selected) Color.Transparent else SiowColors.OutlineSoft),
                        tonalElevation = 0.dp,
                        modifier = Modifier.clickable { category = cat },
                    ) {
                        Text(
                            com.siow.mobile.util.Strings.t(lang, labels[cat] ?: cat),
                            style = MaterialTheme.typography.labelMedium,
                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 8.dp),
                        )
                    }
                }
            }
        }
        androidx.compose.foundation.lazy.grid.LazyVerticalGrid(
            columns = androidx.compose.foundation.lazy.grid.GridCells.Adaptive(minSize = 46.dp),
            modifier = Modifier.fillMaxWidth().height(340.dp),
            contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp, vertical = 4.dp),
        ) {
            if (customFiltered.isNotEmpty()) {
                item(span = { androidx.compose.foundation.lazy.grid.GridItemSpan(maxLineSpan) }) {
                    Text(
                        tr("emoji.custom"),
                        style = MaterialTheme.typography.labelMedium,
                        color = SiowColors.Muted,
                        modifier = Modifier.padding(start = 6.dp, top = 6.dp, bottom = 4.dp),
                    )
                }
                gridItems(customFiltered, key = { "ce:" + it.id }) { e ->
                    val url = remember(e.url) { store.fileUrl(e.url) }
                    Box(
                        Modifier
                            .size(46.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .clickable {
                                onPick(if (reactionMode) "ce:${e.id}" else ":${e.shortcode}:")
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        if (url != null) {
                            AsyncImage(
                                model = ImageRequest.Builder(LocalContext.current).data(url).build(),
                                contentDescription = ":${e.shortcode}:",
                                modifier = Modifier.size(34.dp),
                            )
                        } else {
                            Text(":${e.shortcode}:", fontSize = 10.sp, color = SiowColors.TextDim, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                if (q.isEmpty() && filtered.isNotEmpty()) {
                    item(span = { androidx.compose.foundation.lazy.grid.GridItemSpan(maxLineSpan) }) {
                        Text(
                            tr("emoji.title"),
                            style = MaterialTheme.typography.labelMedium,
                            color = SiowColors.Muted,
                            modifier = Modifier.padding(start = 6.dp, top = 10.dp, bottom = 4.dp),
                        )
                    }
                }
            }
            gridItems(filtered, key = { "u:" + it.e }) { e ->
                Box(
                    Modifier
                        .size(46.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .clickable { onPick(e.e) },
                    contentAlignment = Alignment.Center,
                ) {
                    Text(e.e, fontSize = 26.sp, maxLines = 1)
                }
            }
            if (filtered.isEmpty() && customFiltered.isEmpty()) {
                item(span = { androidx.compose.foundation.lazy.grid.GridItemSpan(maxLineSpan) }) {
                    Text(
                        tr("emoji.no_results"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = SiowColors.Muted,
                        modifier = Modifier.padding(20.dp).fillMaxWidth(),
                        textAlign = androidx.compose.ui.text.style.TextAlign.Center,
                    )
                }
            }
        }
    }
}

// ------------------------------------------------------------------ GIF picker

@Composable
fun GifPickerContent(
    store: Store,
    state: com.siow.mobile.data.AppState,
    onPick: (Attachment) -> Unit,
    modifier: Modifier = Modifier,
) {
    val lang = LocalLang.current
    val scope = rememberCoroutineScope()
    var query by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var ingestingId by remember { mutableStateOf<String?>(null) }
    var results by remember { mutableStateOf<List<GifResult>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var searched by remember { mutableStateOf(false) }
    val configured = remember(state.gifConfigured) { state.gifConfigured }
    val provider = state.gifProvider

    fun runSearch() {
        val q = query.trim()
        if (q.isEmpty() || loading) return
        loading = true
        error = null
        scope.launch {
            try {
                val res = store.searchGifs(q)
                results = res.results.take(30)
                searched = true
                if (!res.configured) error = com.siow.mobile.util.Strings.t(lang, "gif.unavailable")
            } catch (e: Throwable) {
                error = store.errorText(e)
                results = emptyList()
            } finally {
                loading = false
            }
        }
    }

    fun pick(g: GifResult) {
        if (ingestingId != null) return
        ingestingId = g.id
        error = null
        scope.launch {
            try {
                val att = store.ingestGif(g.id)
                onPick(att)
            } catch (e: Throwable) {
                error = store.errorText(e)
            } finally {
                ingestingId = null
            }
        }
    }

    Column(modifier.fillMaxWidth().imePadding()) {
        if (!configured) {
            Text(
                tr("gif.unavailable"),
                style = MaterialTheme.typography.bodyMedium,
                color = SiowColors.TextDim,
                modifier = Modifier.padding(20.dp),
            )
            return@Column
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SiowField(
                value = query,
                onValueChange = { query = it.take(80) },
                placeholder = tr("gif.search"),
                leadingIcon = { Icon(Icons.Default.GifBox, null, tint = SiowColors.Muted, modifier = Modifier.size(19.dp)) },
                keyboardType = KeyboardType.Text,
                modifier = Modifier.weight(1f),
                shape = RoundedCornerShape(50),
            )
            SiowButton(
                text = tr("search"),
                onClick = { runSearch() },
                loading = loading,
                enabled = query.trim().isNotEmpty(),
                modifier = Modifier.height(48.dp),
            )
        }
        if (provider != null) {
            Text(
                com.siow.mobile.util.Strings.t(lang, "gif.provider_remote", "provider" to provider),
                style = MaterialTheme.typography.labelSmall,
                color = SiowColors.Muted,
                modifier = Modifier.padding(start = 20.dp, top = 6.dp, end = 20.dp),
            )
        }
        val err = error
        if (err != null) {
            Spacer(Modifier.height(8.dp))
            InlineError(err, Modifier.padding(horizontal = 16.dp))
        }
        when {
            loading -> LoadingState(tr("gif.loading"), Modifier.height(220.dp))
            results.isEmpty() && searched && err == null -> EmptyState(Icons.Default.GifBox, tr("gif.no_results"), modifier = Modifier.heightIn(min = 180.dp))
            else -> androidx.compose.foundation.lazy.LazyColumn(
                modifier = Modifier.fillMaxWidth().height(360.dp),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(results, key = { it.id.ifEmpty { it.title + it.previewUrl } }) { g ->
                    val busy = ingestingId == g.id
                    Surface(
                        shape = RoundedCornerShape(14.dp),
                        color = SiowColors.Surface2,
                        modifier = Modifier.fillMaxWidth().clickable(enabled = ingestingId == null) { pick(g) },
                    ) {
                        Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Box(
                                Modifier
                                    .size(44.dp)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(SiowColors.Accent.copy(alpha = 0.13f)),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (busy) CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
                                else Icon(Icons.Default.GifBox, null, tint = SiowColors.Accent, modifier = Modifier.size(22.dp))
                            }
                            Column(Modifier.weight(1f)) {
                                Text(
                                    g.title.ifBlank { tr("gif.title") },
                                    style = MaterialTheme.typography.titleSmall,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    if (g.provider.isNotBlank()) "${g.provider} • ${g.width}×${g.height}" else "${g.width}×${g.height}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = SiowColors.Muted,
                                )
                            }
                            Text(tr("gif.send"), style = MaterialTheme.typography.labelMedium, color = SiowColors.Accent2, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }
        }
    }
}
