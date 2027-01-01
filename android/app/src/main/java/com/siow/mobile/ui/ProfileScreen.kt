package com.siow.mobile.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Logout
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.Forum
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.MusicNote
import androidx.compose.material.icons.filled.PhotoCamera
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Wallpaper
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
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
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import coil.request.ImageRequest
import com.siow.mobile.BuildConfig
import com.siow.mobile.data.AppState
import com.siow.mobile.data.Channel as SiowChannel
import com.siow.mobile.data.ConnStatus
import com.siow.mobile.data.OwnProfile
import com.siow.mobile.data.Privacy
import com.siow.mobile.data.PublicProfile
import com.siow.mobile.data.Store
import com.siow.mobile.data.ToastKind
import com.siow.mobile.util.Files
import com.siow.mobile.util.Fmt
import com.siow.mobile.util.Strings
import com.siow.mobile.voice.VoiceUiState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private val HEX_COLOR = Regex("^#[0-9a-fA-F]{6}$")
private val ACCENT_PRESETS = listOf("#F0B45A", "#63D4C5", "#F58E6B", "#FF6B78", "#8AB4FF", "#B99CFF", "#5FD6A1", "#F3C36B")
private val PRESENCE_OPTIONS = listOf("online", "idle", "dnd", "invisible")

private fun normHex(raw: String?): String {
    val t = raw?.trim().orEmpty().removePrefix("#")
    return if (t.isEmpty()) "" else "#" + t.lowercase()
}

private fun presenceLabelKey(p: String): String = when (p) {
    "idle" -> "presence.idle"
    "dnd" -> "presence.dnd"
    "invisible" -> "presence.invisible"
    else -> "presence.online"
}

private fun diagConnKey(s: ConnStatus): String = when (s) {
    ConnStatus.ONLINE -> "me.diag_connected"
    ConnStatus.CONNECTING -> "me.diag_connecting"
    ConnStatus.RECONNECTING -> "me.diag_reconnecting"
    ConnStatus.STOPPED -> "me.diag_stopped"
}

private fun dateOnly(iso: String?): String {
    val dt = Fmt.dateTime(iso)
    return if (dt.length >= 10) dt.take(10) else dt
}

// ------------------------------------------------------------------ main "Me" screen

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
fun ProfileScreen(
    store: Store,
    state: AppState,
    voiceUi: VoiceUiState,
    onRequestNotifPermission: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val lang = LocalLang.current
    val profile = state.myProfile
    val limits = state.profileLimits

    // ------------------------------------------------------------ editable draft
    var seeded by remember { mutableStateOf(false) }
    var displayName by rememberSaveable { mutableStateOf("") }
    var bio by rememberSaveable { mutableStateOf("") }
    var customStatus by rememberSaveable { mutableStateOf("") }
    var presence by rememberSaveable { mutableStateOf("online") }
    var accent by rememberSaveable { mutableStateOf("") }
    var privacyBio by rememberSaveable { mutableStateOf(true) }
    var privacyStatus by rememberSaveable { mutableStateOf(true) }
    var privacyActivity by rememberSaveable { mutableStateOf(true) }
    var privacyVoice by rememberSaveable { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var imageBusy by remember { mutableStateOf<String?>(null) }
    var confirmSignOut by remember { mutableStateOf(false) }
    var confirmChangeServer by remember { mutableStateOf(false) }
    var showIntel by remember { mutableStateOf(false) }

    fun seedFrom(p: OwnProfile) {
        displayName = p.displayName
        bio = p.bio
        customStatus = p.customStatus
        presence = if (p.presence in PRESENCE_OPTIONS) p.presence else "online"
        accent = p.accentColor
        privacyBio = p.privacy.bio
        privacyStatus = p.privacy.status
        privacyActivity = p.privacy.activity
        privacyVoice = p.privacy.voice
    }

    val dirty = profile != null && (
        displayName.trim() != profile.displayName ||
            bio.trim() != profile.bio ||
            customStatus.trim() != profile.customStatus ||
            presence != profile.presence ||
            normHex(accent) != normHex(profile.accentColor) ||
            privacyBio != profile.privacy.bio ||
            privacyStatus != profile.privacy.status ||
            privacyActivity != profile.privacy.activity ||
            privacyVoice != profile.privacy.voice
        )

    LaunchedEffect(profile?.updatedAt, profile?.id) {
        val p = profile ?: return@LaunchedEffect
        if (!seeded || !dirty) {
            seedFrom(p)
            seeded = true
        }
    }

    val accentNorm = normHex(accent)
    val accentValid = accentNorm.isEmpty() || HEX_COLOR.matches(accentNorm)

    fun handleImage(kind: String, uri: Uri) {
        if (imageBusy != null) return
        imageBusy = kind
        scope.launch {
            try {
                val picked = withContext(Dispatchers.IO) { Files.copyUriToCache(context, uri) }
                val max = if (kind == "avatar") limits.avatarMaxBytes else limits.bannerMaxBytes
                val mime = picked.mime.lowercase()
                val allowed = limits.allowedTypes.any { it.equals(mime, true) }
                val known = mime.isNotEmpty() && mime != "application/octet-stream"
                when {
                    known && !allowed -> store.toast(
                        ToastKind.ERROR,
                        store.str(if (kind == "avatar") "me.avatar_rules" else "me.banner_rules", "size" to Fmt.bytes(max)),
                    )
                    max > 0 && picked.size > max -> store.toast(ToastKind.ERROR, store.str("err_file_too_large"))
                    else -> {
                        val ok = store.uploadProfileImage(kind, picked)
                        if (ok) {
                            store.toast(
                                ToastKind.OK,
                                store.str(if (kind == "avatar") "me.avatar_uploaded" else "me.banner_uploaded"),
                            )
                        }
                    }
                }
            } catch (e: Throwable) {
                store.toast(ToastKind.ERROR, store.errorText(e))
            }
            imageBusy = null
        }
    }

    val avatarPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) handleImage("avatar", uri)
    }
    val bannerPicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) handleImage("banner", uri)
    }

    fun launchAvatar() {
        try {
            avatarPicker.launch("image/*")
        } catch (e: Throwable) {
            store.toast(ToastKind.ERROR, store.errorText(e))
        }
    }

    fun launchBanner() {
        try {
            bannerPicker.launch("image/*")
        } catch (e: Throwable) {
            store.toast(ToastKind.ERROR, store.errorText(e))
        }
    }

    fun removeImage(kind: String) {
        if (imageBusy != null) return
        imageBusy = kind
        scope.launch {
            val ok = store.deleteProfileImage(kind)
            if (ok) store.toast(ToastKind.OK, store.str("me.image_removed"))
            imageBusy = null
        }
    }

    fun save() {
        val p = profile ?: return
        if (saving) return
        if (!accentValid) return
        saving = true
        scope.launch {
            val ok = store.saveProfile(
                displayName = displayName,
                bio = bio,
                customStatus = customStatus,
                presence = presence,
                accentColor = if (accentNorm.isEmpty()) null else accentNorm,
                privacy = Privacy(privacyBio, privacyStatus, privacyActivity, privacyVoice),
            )
            saving = false
            if (ok) store.toast(ToastKind.OK, store.str("me.saved"))
        }
    }

    PullToRefreshBox(
        isRefreshing = refreshing,
        onRefresh = {
            if (!refreshing) {
                refreshing = true
                store.refreshProfile()
                scope.launch {
                    kotlinx.coroutines.delay(650)
                    refreshing = false
                }
            }
        },
        modifier = Modifier.fillMaxSize().background(SiowColors.Bg),
    ) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .statusBarsPadding()
            .verticalScroll(rememberScrollState())
            .padding(bottom = 28.dp),
    ) {
        // ------------------------------------------------------------ header
        SiowScreenHeader(
            title = tr("me.title"),
            subtitle = profile?.let { atHandle(it.username) },
            trailing = {
                ConnectionPill(state)
                SiowIconButton(
                    icon = Icons.Default.Refresh,
                    contentDescription = tr("refresh"),
                    onClick = { store.refreshProfile() },
                    tint = SiowColors.TextDim,
                    background = SiowColors.Surface,
                    borderColor = SiowColors.OutlineSoft,
                )
            },
        )

        if (profile == null) {
            LoadingState(tr("loading"))
        } else {
            // ------------------------------------------------------------ profile card
            Surface(
                shape = RoundedCornerShape(24.dp),
                color = SiowColors.Surface,
                border = BorderStroke(1.dp, SiowColors.OutlineSoft),
                tonalElevation = 0.dp,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp),
            ) {
                Column(Modifier.fillMaxWidth()) {
                    val bannerUrl = remember(profile.bannerUrl) { store.fileUrl(profile.bannerUrl) }
                    Box(Modifier.fillMaxWidth().height(116.dp).background(SiowColors.OwnBubble)) {
                        if (bannerUrl != null) {
                            AsyncImage(
                                model = ImageRequest.Builder(LocalContext.current).data(bannerUrl).crossfade(true).build(),
                                contentDescription = tr("me.change_banner"),
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxSize(),
                            )
                        } else {
                            Box(
                                Modifier.fillMaxSize().background(
                                    Brush.linearGradient(listOf(Color(0xFF2A2114), Color(0xFF152524), Color(0xFF141920)))
                                )
                            )
                        }
                        Row(
                            modifier = Modifier.align(Alignment.BottomEnd).padding(8.dp),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            BannerChip(
                                icon = Icons.Default.Wallpaper,
                                label = tr("me.change_banner"),
                                busy = imageBusy == "banner",
                                enabled = imageBusy == null,
                                onClick = { launchBanner() },
                            )
                            if (bannerUrl != null) {
                                BannerChip(
                                    icon = Icons.Default.Close,
                                    label = tr("me.remove_banner"),
                                    busy = false,
                                    enabled = imageBusy == null,
                                    onClick = { removeImage("banner") },
                                )
                            }
                        }
                    }

                    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 14.dp)) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            val avatarUrl = remember(profile.avatarUrl) { store.fileUrl(profile.avatarUrl) }
                            Box(Modifier.size(72.dp)) {
                                SiowAvatar(
                                    initials = profile.displayName.ifBlank { profile.username }.split(Regex("\\s+")).filter { it.isNotEmpty() }.take(2)
                                        .joinToString("") { it.first().uppercase() }.ifEmpty { profile.username.take(1).uppercase() },
                                    colorHex = profile.avatarColor,
                                    accentHex = profile.accentColor,
                                    avatarUrl = profile.avatarUrl,
                                    size = 72.dp,
                                    presence = PresenceInfo(profile.presence != "invisible" && profile.presence != "offline", profile.presence),
                                )
                                if (imageBusy == "avatar") {
                                    Box(
                                        Modifier.size(72.dp).clip(CircleShape).background(Color(0x99000000)),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        CircularProgressIndicator(color = Color.White, strokeWidth = 2.dp, modifier = Modifier.size(22.dp))
                                    }
                                }
                                if (avatarUrl == null) Unit
                            }
                            Column(Modifier.weight(1f)) {
                                Text(
                                    text = profile.displayName.ifBlank { profile.username },
                                    style = MaterialTheme.typography.titleLarge,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = atHandle(profile.username),
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = SiowColors.TextDim,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (profile.roleName.isNotBlank()) {
                                    Spacer(Modifier.height(4.dp))
                                    Pill(profile.roleName, color = hexColor(profile.roleColor, SiowColors.Accent2), filled = true)
                                }
                            }
                        }
                        Spacer(Modifier.height(10.dp))
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            SmallOutlinedButton(
                                icon = Icons.Default.PhotoCamera,
                                label = tr("me.change_avatar"),
                                enabled = imageBusy == null,
                                onClick = { launchAvatar() },
                            )
                            if (!profile.avatarUrl.isNullOrBlank()) {
                                SmallOutlinedButton(
                                    icon = Icons.Default.Close,
                                    label = tr("me.remove_avatar"),
                                    enabled = imageBusy == null,
                                    onClick = { removeImage("avatar") },
                                )
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            tr("me.avatar_rules", "size" to Fmt.bytes(limits.avatarMaxBytes)),
                            style = MaterialTheme.typography.labelSmall,
                            color = SiowColors.Muted,
                        )
                        Text(
                            tr("me.banner_rules", "size" to Fmt.bytes(limits.bannerMaxBytes)),
                            style = MaterialTheme.typography.labelSmall,
                            color = SiowColors.Muted,
                        )
                    }
                }
            }

            // ------------------------------------------------------------ edit form
            ProfileCard(tr("me.profile")) {
                SiowField(
                    value = displayName,
                    onValueChange = { displayName = it.take(limits.displayNameMax) },
                    label = tr("me.display_name"),
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 6.dp), horizontalArrangement = Arrangement.End) {
                    Text(
                        tr("me.profile_limits", "n" to displayName.length, "max" to limits.displayNameMax),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (displayName.length >= limits.displayNameMax) SiowColors.Warning else SiowColors.Muted,
                    )
                }
                SiowField(
                    value = customStatus,
                    onValueChange = { customStatus = it.take(limits.statusMax) },
                    label = tr("me.status"),
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 6.dp), horizontalArrangement = Arrangement.End) {
                    Text(
                        tr("me.profile_limits", "n" to customStatus.length, "max" to limits.statusMax),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (customStatus.length >= limits.statusMax) SiowColors.Warning else SiowColors.Muted,
                    )
                }
                SiowField(
                    value = bio,
                    onValueChange = { bio = it.take(limits.bioMax) },
                    label = tr("me.bio"),
                    enabled = !saving,
                    singleLine = false,
                    maxLines = 4,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(Modifier.fillMaxWidth().padding(top = 2.dp), horizontalArrangement = Arrangement.End) {
                    Text(
                        tr("me.profile_limits", "n" to bio.length, "max" to limits.bioMax),
                        style = MaterialTheme.typography.labelSmall,
                        color = if (bio.length >= limits.bioMax) SiowColors.Warning else SiowColors.Muted,
                    )
                }
                Spacer(Modifier.height(10.dp))
                Text(tr("me.presence"), style = MaterialTheme.typography.labelLarge, color = SiowColors.TextDim)
                Spacer(Modifier.height(6.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (opt in PRESENCE_OPTIONS) {
                        val selected = presence == opt
                        val dot = presenceColor(opt, online = opt != "invisible")
                        Surface(
                            shape = RoundedCornerShape(13.dp),
                            color = if (selected) SiowColors.Accent.copy(alpha = 0.18f) else SiowColors.Surface2,
                            border = BorderStroke(1.dp, if (selected) SiowColors.Accent else SiowColors.Outline),
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(13.dp))
                                .clickable(enabled = !saving) {
                                    if (presence == opt) return@clickable
                                    presence = opt
                                    scope.launch {
                                        val ok = store.setPresence(opt)
                                        if (!ok) presence = store.state.value.myProfile?.presence ?: opt
                                    }
                                },
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 4.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.Center,
                            ) {
                                Box(Modifier.size(8.dp).clip(CircleShape).background(dot))
                                Spacer(Modifier.width(4.dp))
                                Text(
                                    text = tr(presenceLabelKey(opt)),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (selected) SiowColors.Text else SiowColors.TextDim,
                                    fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }

                Spacer(Modifier.height(12.dp))
                Text(tr("me.accent_color"), style = MaterialTheme.typography.labelLarge, color = SiowColors.TextDim)
                Spacer(Modifier.height(6.dp))
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    for (c in ACCENT_PRESETS) {
                        val selected = accentNorm == c.lowercase()
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .border(2.dp, if (selected) SiowColors.Text else Color.Transparent, CircleShape)
                                .padding(4.dp)
                                .clip(CircleShape)
                                .background(parseHexColor(c))
                                .clickable(enabled = !saving) { accent = c },
                        )
                    }
                }
                Spacer(Modifier.height(8.dp))
                SiowField(
                    value = accent,
                    onValueChange = { v -> accent = v.take(7) },
                    label = tr("me.accent_color") + " (#RRGGBB)",
                    enabled = !saving,
                    isError = !accentValid,
                    leadingIcon = {
                        Box(
                            Modifier
                                .padding(start = 12.dp)
                                .size(18.dp)
                                .clip(CircleShape)
                                .background(if (accentValid) parseHexColor(accentNorm.ifEmpty { null }, SiowColors.Accent) else SiowColors.Muted)
                        )
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                if (!accentValid) {
                    Spacer(Modifier.height(4.dp))
                    Text(
                        tr("me.accent_color") + ": #RRGGBB",
                        style = MaterialTheme.typography.labelSmall,
                        color = SiowColors.Danger,
                    )
                }
            }

            // ------------------------------------------------------------ privacy
            ProfileCard(tr("me.privacy")) {
                PrivacyRow(tr("me.privacy_bio"), privacyBio, !saving) { privacyBio = it }
                PrivacyRow(tr("me.privacy_status"), privacyStatus, !saving) { privacyStatus = it }
                PrivacyRow(tr("me.privacy_activity"), privacyActivity, !saving) { privacyActivity = it }
                PrivacyRow(tr("me.privacy_voice"), privacyVoice, !saving) { privacyVoice = it }
            }

            // ------------------------------------------------------------ save
            Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp)) {
                if (dirty) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(bottom = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(Modifier.size(7.dp).clip(CircleShape).background(SiowColors.Warning))
                        Text(
                            tr("me.unsaved_changes"),
                            style = MaterialTheme.typography.labelMedium,
                            color = SiowColors.Warning,
                        )
                    }
                }
                SiowButton(
                    text = tr("me.save_profile"),
                    onClick = { save() },
                    enabled = dirty && accentValid && !saving,
                    loading = saving,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            // ------------------------------------------------------------ account
            ProfileCard(tr("me.account")) {
                DiagRow(tr("me.display_name"), profile.displayName.ifBlank { "-" })
                DiagRow(tr("connect.username"), atHandle(profile.username))
                if (profile.roleName.isNotBlank()) {
                    DiagRow(tr("me.role"), profile.roleName)
                }
                val joined = dateOnly(profile.createdAt)
                if (joined.isNotBlank()) {
                    DiagRow(tr("me.joined", "date" to joined), "")
                }
                if (profile.badges.isNotEmpty()) {
                    Spacer(Modifier.height(6.dp))
                    Text(tr("me.badges"), style = MaterialTheme.typography.labelMedium, color = SiowColors.Muted)
                    Spacer(Modifier.height(6.dp))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (b in profile.badges) {
                            Pill(b.name, color = parseHexColor(b.color, SiowColors.Accent2))
                        }
                    }
                } else {
                    Spacer(Modifier.height(6.dp))
                    Text(tr("me.no_badges"), style = MaterialTheme.typography.labelSmall, color = SiowColors.Muted)
                }
            }

            // ------------------------------------------------------------ settings
            ProfileCard(tr("me.settings")) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                    Text(tr("language"), style = MaterialTheme.typography.bodyMedium, color = SiowColors.Text, modifier = Modifier.weight(1f))
                    LangSwitch(state.language, { store.setLanguage(it) })
                }
                ToggleRow(
                    title = tr("me.notifications"),
                    subtitle = tr("me.notifications_desc"),
                    checked = state.notificationsEnabled,
                    onChange = { enabled ->
                        if (enabled) {
                            store.setNotificationsEnabled(true)
                            onRequestNotifPermission()
                        } else {
                            store.setNotificationsEnabled(false)
                        }
                    },
                )
                ToggleRow(
                    title = tr("me.keep_alive"),
                    subtitle = tr("me.keep_alive_desc"),
                    checked = state.keepAlive,
                    onChange = { store.setKeepAlive(it) },
                )
                Spacer(Modifier.height(8.dp))
                Text(tr("me.voice_quality"), style = MaterialTheme.typography.labelLarge, color = SiowColors.TextDim)
                Spacer(Modifier.height(6.dp))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(SiowColors.Surface2, RoundedCornerShape(13.dp))
                        .padding(4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    SegmentButton(tr("me.voice_quality_low"), state.voiceQuality == "low", Modifier.weight(1f)) { store.setVoiceQuality("low") }
                    SegmentButton(tr("me.voice_quality_balanced"), state.voiceQuality == "balanced", Modifier.weight(1f)) { store.setVoiceQuality("balanced") }
                    SegmentButton(tr("me.voice_quality_high"), state.voiceQuality == "high", Modifier.weight(1f)) { store.setVoiceQuality("high") }
                }
                Spacer(Modifier.height(14.dp))
                Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Icon(Icons.Default.Download, contentDescription = null, tint = SiowColors.Accent2, modifier = Modifier.size(20.dp))
                    Column(Modifier.weight(1f)) {
                        Text(tr("me.downloads"), style = MaterialTheme.typography.titleSmall, color = SiowColors.Text)
                        Text(tr("me.downloads_desc"), style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
                    }
                }
                Spacer(Modifier.height(12.dp))
                Text(
                    tr("me.app_version", "version" to BuildConfig.VERSION_NAME),
                    style = MaterialTheme.typography.labelSmall,
                    color = SiowColors.Muted,
                )
            }

            // ------------------------------------------------------------ diagnostics
            ProfileCard(tr("me.diagnostics")) {
                val conn = state.connection
                val serverUrl = state.session?.serverUrl ?: state.serverUrl
                DiagRow(tr("me.diag_server"), serverUrl)
                DiagRow(tr("me.diag_connection"), tr(diagConnKey(conn.status)))
                DiagRow(
                    tr("me.diag_latency"),
                    if (conn.latencyMs > 0) tr("me.diag_ms", "n" to conn.latencyMs) else tr("me.diag_none"),
                )
                DiagRow(tr("me.diag_attempt"), conn.attempt.toString())
                val usesTls = serverUrl.startsWith("https://", ignoreCase = true) || serverUrl.startsWith("wss://", ignoreCase = true)
                DiagRow(tr("me.diag_transport"), tr(if (usesTls) "me.diag_transport_value" else "me.diag_transport_value_loopback"))
                val voiceStateKey = when {
                    voiceUi.joined -> "me.diag_connected"
                    voiceUi.joining -> "me.diag_connecting"
                    voiceUi.desiredChannelId != null && conn.status != ConnStatus.ONLINE -> "me.diag_reconnecting"
                    voiceUi.desiredChannelId != null -> "me.diag_connecting"
                    else -> "me.diag_voice_state"
                }
                val voiceRoomId = voiceUi.desiredChannelId ?: voiceUi.roomChannelId
                val voiceRoomName = state.channels.firstOrNull { it.id == voiceRoomId }?.name
                DiagRow(tr("me.diag_voice"), tr(voiceStateKey))
                DiagRow(tr("me.diag_voice_room"), voiceRoomName?.let { "#$it" } ?: tr("me.diag_none"))
                val peerStates = voiceUi.peerStates
                val peerValue = if (voiceUi.desiredChannelId == null && peerStates.isEmpty()) {
                    tr("me.diag_none")
                } else {
                    val counts = peerStates.values.groupingBy { it }.eachCount()
                    val summary = if (counts.isEmpty()) {
                        ""
                    } else {
                        counts.entries.joinToString(", ") { (st, n) ->
                            val k = if (st in setOf("new", "connecting", "connected", "disconnected", "failed", "closed")) Strings.t(lang, "voice.status_$st") else st
                            "$k: $n"
                        }
                    }
                    "${peerStates.size}" + if (summary.isNotEmpty()) " ($summary)" else ""
                }
                DiagRow(tr("me.diag_voice_peers"), peerValue)
                DiagRow(tr("me.diag_user"), state.me?.let { atHandle(it.username) } ?: tr("me.diag_none"))
                DiagRow(tr("me.diag_server_version"), state.server?.version?.takeIf { it.isNotBlank() } ?: tr("me.diag_none"))
                Spacer(Modifier.height(10.dp))
                SiowButton(
                    text = tr("me.diag_reconnect"),
                    onClick = { store.reconnectNow() },
                    icon = Icons.Default.Refresh,
                    accent = SiowColors.Accent2,
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(8.dp))
                SiowOutlineButton(
                    text = tr("me.ati_open"),
                    onClick = { showIntel = true },
                    modifier = Modifier.fillMaxWidth(),
                    tint = SiowColors.Accent2,
                )
            }

            // ------------------------------------------------------------ server & sign out
            Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 8.dp)) {
                OutlinedButton(
                    onClick = { confirmChangeServer = true },
                    shape = RoundedCornerShape(14.dp),
                    border = BorderStroke(1.dp, SiowColors.Outline),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                    modifier = Modifier.fillMaxWidth().height(48.dp),
                ) {
                    Icon(Icons.Default.Public, contentDescription = null, tint = SiowColors.Text, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(tr("me.change_server"), color = SiowColors.Text, fontWeight = FontWeight.SemiBold)
                }
                Spacer(Modifier.height(8.dp))
                OutlinedButton(
                    onClick = { confirmSignOut = true },
                    shape = RoundedCornerShape(14.dp),
                    border = BorderStroke(1.dp, SiowColors.Danger.copy(alpha = 0.55f)),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                    modifier = Modifier.fillMaxWidth().height(48.dp),
                ) {
                    Icon(Icons.AutoMirrored.Filled.Logout, contentDescription = null, tint = SiowColors.Danger, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(tr("me.sign_out"), color = SiowColors.Danger, fontWeight = FontWeight.SemiBold)
                }
            }
        }
    }
    }

    if (confirmSignOut) {
        ConfirmDialog(
            title = tr("me.sign_out"),
            body = tr("me.sign_out_confirm"),
            confirmLabel = tr("me.sign_out"),
            onConfirm = {
                confirmSignOut = false
                store.logout()
            },
            onDismiss = { confirmSignOut = false },
        )
    }
    if (confirmChangeServer) {
        ConfirmDialog(
            title = tr("me.change_server"),
            body = tr("me.change_server_confirm"),
            confirmLabel = tr("me.change_server"),
            onConfirm = {
                confirmChangeServer = false
                store.changeServer()
            },
            onDismiss = { confirmChangeServer = false },
        )
    }
    if (showIntel) {
        ConnectionIntelligenceDialog(
            snapshot = state.ati,
            onDismiss = { showIntel = false },
            voiceUi = voiceUi,
        )
    }
}

@Composable
private fun ProfileCard(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp)) {
        SectionTitle(title, Modifier.padding(horizontal = 4.dp, vertical = 2.dp))
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = SiowColors.Surface,
            border = BorderStroke(1.dp, SiowColors.OutlineSoft),
            tonalElevation = 0.dp,
            modifier = Modifier.fillMaxWidth(),
        ) {
            Column(Modifier.fillMaxWidth().padding(14.dp), content = content)
        }
    }
}

@Composable
private fun BannerChip(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    busy: Boolean,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(50),
        color = Color(0xB3000000),
        contentColor = Color.White,
        modifier = Modifier.clip(RoundedCornerShape(50)).clickable(enabled = enabled, onClick = onClick),
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (busy) {
                CircularProgressIndicator(color = Color.White, strokeWidth = 1.5.dp, modifier = Modifier.size(13.dp))
            } else {
                Icon(icon, contentDescription = null, tint = Color.White, modifier = Modifier.size(14.dp))
            }
            Text(label, style = MaterialTheme.typography.labelSmall, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1)
        }
    }
}

@Composable
private fun SmallOutlinedButton(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(12.dp),
        border = BorderStroke(1.dp, SiowColors.Outline),
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 0.dp),
        modifier = Modifier.height(40.dp),
    ) {
        Icon(icon, contentDescription = null, tint = SiowColors.Accent2, modifier = Modifier.size(16.dp))
        Spacer(Modifier.width(6.dp))
        Text(label, style = MaterialTheme.typography.labelMedium, color = SiowColors.Text, maxLines = 1)
    }
}

@Composable
private fun PrivacyRow(label: String, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(label, style = MaterialTheme.typography.bodyMedium, color = SiowColors.Text, modifier = Modifier.weight(1f))
        Switch(
            checked = checked,
            onCheckedChange = onChange,
            enabled = enabled,
            colors = siowSwitchColors(),
        )
    }
}

@Composable
private fun ToggleRow(title: String, subtitle: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium, color = SiowColors.Text, fontWeight = FontWeight.SemiBold)
            Text(subtitle, style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
        }
        Switch(checked = checked, onCheckedChange = onChange, colors = siowSwitchColors())
    }
}

@Composable
private fun siowSwitchColors() = SwitchDefaults.colors(
    checkedThumbColor = SiowColors.AccentInk,
    checkedTrackColor = SiowColors.Accent,
    checkedBorderColor = SiowColors.Accent,
    uncheckedThumbColor = SiowColors.TextDim,
    uncheckedTrackColor = SiowColors.Surface3,
    uncheckedBorderColor = SiowColors.Outline,
)

@Composable
private fun DiagRow(label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            color = SiowColors.Muted,
            modifier = Modifier.weight(0.45f),
        )
        Text(
            text = value.ifBlank { "-" },
            style = MaterialTheme.typography.bodySmall,
            color = SiowColors.Text,
            textAlign = TextAlign.End,
            modifier = Modifier.weight(0.55f),
        )
    }
}

// ------------------------------------------------------------------ public profile sheet

@Composable
fun ProfileSheetContent(
    store: Store,
    state: AppState,
    userId: String,
    onOpenVoiceChannel: (String) -> Unit,
    onMessage: (String) -> Unit,
    onClose: () -> Unit,
) {
    var loading by remember(userId) { mutableStateOf(true) }
    var error by remember(userId) { mutableStateOf<String?>(null) }
    var profile by remember(userId) { mutableStateOf<PublicProfile?>(null) }
    var reload by remember(userId) { mutableStateOf(0) }

    LaunchedEffect(userId, reload) {
        loading = true
        error = null
        try {
            profile = store.fetchPublicProfile(userId)
        } catch (e: Throwable) {
            error = store.errorText(e)
        }
        loading = false
    }

    when {
        loading && profile == null -> LoadingState(tr("profile.loading"))
        error != null && profile == null -> ErrorState(
            text = error ?: tr("profile.load_failed"),
            onRetry = { reload += 1 },
        )
        profile != null -> PublicProfileCard(
            store = store,
            profile = profile!!,
            myId = state.me?.id,
            channels = state.channels,
            onOpenVoiceChannel = onOpenVoiceChannel,
            onMessage = onMessage,
            onClose = onClose,
        )
        else -> LoadingState(tr("profile.loading"))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PublicProfileCard(
    store: Store,
    profile: PublicProfile,
    myId: String?,
    channels: List<SiowChannel>,
    onOpenVoiceChannel: (String) -> Unit,
    onMessage: (String) -> Unit,
    onClose: () -> Unit,
) {
    val context = LocalContext.current
    val isSelf = myId != null && profile.id == myId
    val bannerUrl = remember(profile.bannerUrl) { store.fileUrl(profile.bannerUrl) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(bottom = 16.dp),
    ) {
        // Banner
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(116.dp)
                .padding(horizontal = 16.dp)
                .clip(RoundedCornerShape(18.dp))
                .background(SiowColors.OwnBubble),
        ) {
            if (bannerUrl != null) {
                AsyncImage(
                    model = ImageRequest.Builder(context).data(bannerUrl).crossfade(true).build(),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                Box(
                    Modifier.fillMaxSize().background(
                        Brush.linearGradient(listOf(Color(0xFF2A2114), Color(0xFF152524), Color(0xFF141920)))
                    )
                )
            }
        }

        Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                SiowAvatar(
                    initials = profile.displayName.ifBlank { profile.username }.split(Regex("\\s+")).filter { it.isNotEmpty() }.take(2)
                        .joinToString("") { it.first().uppercase() }.ifEmpty { profile.username.take(1).uppercase() },
                    colorHex = profile.avatarColor,
                    accentHex = profile.accentColor,
                    avatarUrl = profile.avatarUrl,
                    size = 72.dp,
                    presence = PresenceInfo(profile.online, profile.presence),
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        text = profile.displayName.ifBlank { profile.username }.ifBlank { tr("profile.unknown") },
                        style = MaterialTheme.typography.titleLarge,
                        fontWeight = FontWeight.Bold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = atHandle(profile.username.ifBlank { "?" }),
                        style = MaterialTheme.typography.bodyMedium,
                        color = SiowColors.TextDim,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(5.dp))
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val pColor = presenceColor(profile.presence, profile.online)
                        Pill(
                            text = tr(presenceKey(profile.online, profile.presence)),
                            color = pColor,
                            leading = { Box(Modifier.size(6.dp).clip(CircleShape).background(pColor)) },
                        )
                        if (profile.roleName.isNotBlank()) {
                            Pill(profile.roleName, color = parseHexColor(profile.roleColor, SiowColors.Accent2), filled = true)
                        }
                    }
                }
            }

            val status = profile.customStatus
            if (!status.isNullOrBlank()) {
                Spacer(Modifier.height(10.dp))
                Surface(shape = RoundedCornerShape(12.dp), color = SiowColors.Surface2, modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(Modifier.size(7.dp).clip(CircleShape).background(SiowColors.Accent2))
                        Text(status, style = MaterialTheme.typography.bodySmall, color = SiowColors.Text)
                    }
                }
            }

            // Activity / voice presence
            val activityKind = profile.activityKind
            val voiceId = profile.voiceChannelId
            val voiceName = profile.voiceChannelName
            if (activityKind != null || (voiceId != null && !voiceName.isNullOrBlank())) {
                Spacer(Modifier.height(10.dp))
                Surface(shape = RoundedCornerShape(12.dp), color = SiowColors.Surface2, modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        if (activityKind != null) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Icon(Icons.Default.MusicNote, contentDescription = null, tint = SiowColors.Success, modifier = Modifier.size(17.dp))
                                Text(tr("profile.playing"), style = MaterialTheme.typography.bodySmall, color = SiowColors.TextDim)
                            }
                        }
                        if (voiceId != null && !voiceName.isNullOrBlank()) {
                            val channelKnown = channels.any { it.id == voiceId && it.isVoice }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(8.dp))
                                    .then(
                                        if (channelKnown) Modifier.clickable {
                                            onClose()
                                            onOpenVoiceChannel(voiceId)
                                        } else Modifier
                                    )
                                    .padding(vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Default.GraphicEq, contentDescription = null, tint = SiowColors.Success, modifier = Modifier.size(17.dp))
                                Text(
                                    tr("profile.in_voice", "channel" to voiceName),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = SiowColors.Success,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
            }

            // Bio
            Spacer(Modifier.height(12.dp))
            SectionTitle(tr("profile.about"), Modifier.padding(vertical = 2.dp))
            val bio = profile.bio
            if (!bio.isNullOrBlank()) {
                Text(bio, style = MaterialTheme.typography.bodyMedium, color = SiowColors.TextDim)
            } else if (!isSelf) {
                Text(tr("profile.bio_hidden"), style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
            } else {
                Text("-", style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
            }

            // Badges
            if (profile.badges.isNotEmpty()) {
                Spacer(Modifier.height(12.dp))
                SectionTitle(tr("profile.badges"), Modifier.padding(vertical = 2.dp))
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (b in profile.badges) {
                        Pill(b.name, color = parseHexColor(b.color, SiowColors.Accent2))
                    }
                }
            }

            val created = dateOnly(profile.createdAt)
            if (created.isNotBlank()) {
                Spacer(Modifier.height(12.dp))
                Text(
                    tr("profile.member_since", "date" to created),
                    style = MaterialTheme.typography.labelSmall,
                    color = SiowColors.Muted,
                )
            }

            Spacer(Modifier.height(16.dp))
            if (isSelf) {
                Text(
                    tr("profile.self"),
                    style = MaterialTheme.typography.labelMedium,
                    color = SiowColors.Muted,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
                )
            } else {
                SiowButton(
                    text = tr("friends.message"),
                    onClick = {
                        onClose()
                        onMessage(profile.id)
                    },
                    icon = Icons.Default.Forum,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}
