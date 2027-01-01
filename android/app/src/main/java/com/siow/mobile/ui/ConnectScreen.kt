package com.siow.mobile.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.Visibility
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.siow.mobile.BuildConfig
import com.siow.mobile.data.AppState
import com.siow.mobile.data.Endpoints
import com.siow.mobile.data.Store

@Composable
fun ConnectScreen(store: Store, state: AppState) {
    val lang = LocalLang.current
    val focus = LocalFocusManager.current
    var server by rememberSaveable { mutableStateOf(state.serverUrl) }
    var tab by rememberSaveable { mutableStateOf("login") }
    var username by rememberSaveable { mutableStateOf(state.lastUsername) }
    var password by rememberSaveable { mutableStateOf("") }
    var displayName by rememberSaveable { mutableStateOf("") }
    var invite by rememberSaveable { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }
    val scroll = rememberScrollState()

    // Reflect saved/probed/cleared endpoints from the store when they change
    // (for example after checking a server or changing server from Profile).
    LaunchedEffect(state.serverUrl) {
        if (state.serverUrl != server) server = state.serverUrl
    }

    val normalizedInput = remember(server) { runCatching { Endpoints.normalizeServerUrl(server) }.getOrNull() }
    val prefilled = Endpoints.CONFIGURED_PREFILL.isNotEmpty() && server == Endpoints.CONFIGURED_PREFILL
    val probeMatches = normalizedInput != null && state.probeUrl == normalizedInput
    val busy = state.loginBusy
    val registering = tab == "register"
    val canSubmit = server.isNotBlank() && username.isNotBlank() && password.isNotBlank() &&
        (!registering || invite.isNotBlank())

    fun submit() {
        focus.clearFocus()
        if (busy || !canSubmit) return
        if (tab == "login") store.login(server, username, password)
        else store.register(server, invite, username, displayName, password)
    }

    Box(Modifier.fillMaxSize()) {
        Column(
            Modifier
                .fillMaxSize()
                .verticalScroll(scroll)
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            // ------------------------------------------------------------ top bar
            Row(
                modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth().padding(top = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SiowWordmark(markSize = 34.dp, textSize = 21.sp)
                Spacer(Modifier.weight(1f))
                LangSwitch(lang, onChange = { store.setLanguage(it) })
            }

            Spacer(Modifier.height(30.dp))

            // ------------------------------------------------------------ hero
            Column(
                modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth(),
                horizontalAlignment = Alignment.Start,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(
                        Modifier
                            .width(22.dp)
                            .height(2.dp)
                            .clip(RoundedCornerShape(1.dp))
                            .background(SiowColors.Accent)
                    )
                    Text(
                        tr("app_name").uppercase(),
                        style = MaterialTheme.typography.labelMedium,
                        color = SiowColors.Accent,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 2.sp,
                    )
                }
                Spacer(Modifier.height(10.dp))
                Text(
                    tr("connect.title"),
                    style = MaterialTheme.typography.displaySmall,
                    color = SiowColors.Text,
                    textAlign = TextAlign.Start,
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    tr("connect.subtitle"),
                    style = MaterialTheme.typography.bodyLarge,
                    color = SiowColors.TextDim,
                    textAlign = TextAlign.Start,
                )
            }

            Spacer(Modifier.height(22.dp))

            // ------------------------------------------------------------ form card
            Surface(
                modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth(),
                shape = RoundedCornerShape(28.dp),
                color = SiowColors.Surface.copy(alpha = 0.96f),
                border = BorderStroke(1.dp, SiowColors.OutlineSoft),
                tonalElevation = 0.dp,
            ) {
                Column(Modifier.padding(16.dp)) {
                    // Server address + probe
                    SiowField(
                        value = server,
                        onValueChange = { server = it.take(300) },
                        label = tr("connect.server"),
                        placeholder = tr("connect.server_hint"),
                        leadingIcon = { Icon(Icons.Default.Public, null, tint = SiowColors.Muted, modifier = Modifier.size(20.dp)) },
                        keyboardType = KeyboardType.Uri,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { focus.clearFocus() }),
                        enabled = !busy,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(8.dp))
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(
                            onClick = { focus.clearFocus(); store.probeServer(server) },
                            enabled = !state.probeBusy && !busy && server.isNotBlank(),
                            shape = RoundedCornerShape(13.dp),
                            border = BorderStroke(1.dp, SiowColors.Outline),
                            contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 14.dp, vertical = 0.dp),
                            modifier = Modifier.height(44.dp),
                        ) {
                            if (state.probeBusy) {
                                CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(8.dp))
                                Text(tr("connect.checking"), style = MaterialTheme.typography.labelMedium, color = SiowColors.TextDim)
                            } else {
                                Text(tr("connect.check"), style = MaterialTheme.typography.labelMedium, color = SiowColors.Text)
                            }
                        }
                    }
                    if (prefilled) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            tr("connect.prefill_hint"),
                            style = MaterialTheme.typography.bodySmall,
                            color = SiowColors.Muted,
                        )
                    }
                    if (!state.probeBusy && probeMatches && state.probe != null) {
                        val h = state.probe
                        Spacer(Modifier.height(4.dp))
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = SiowColors.Success.copy(alpha = 0.09f),
                            border = BorderStroke(1.dp, SiowColors.Success.copy(alpha = 0.25f)),
                            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
                        ) {
                            Row(
                                modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Box(
                                    Modifier.size(28.dp).clip(CircleShape).background(SiowColors.Success.copy(alpha = 0.16f)),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(Icons.Default.CheckCircle, null, tint = SiowColors.Success, modifier = Modifier.size(17.dp))
                                }
                                Spacer(Modifier.width(10.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        tr("connect.health_ok", "name" to h.name, "version" to h.version),
                                        style = MaterialTheme.typography.labelLarge,
                                        color = SiowColors.Text,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        if (h.maxUsers > 0) tr("connect.health_members", "users" to h.users, "max" to h.maxUsers)
                                        else tr("connect.health_unlimited", "users" to h.users),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = SiowColors.TextDim,
                                    )
                                }
                            }
                        }
                    } else if (state.probeError != null && (state.probeUrl == normalizedInput || normalizedInput == null) && !state.probeBusy) {
                        Spacer(Modifier.height(6.dp))
                        InlineError(state.probeError)
                    }

                    Spacer(Modifier.height(10.dp))
                    Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Default.Lock, null, tint = SiowColors.Muted, modifier = Modifier.padding(top = 1.dp).size(13.dp))
                        Text(tr("connect.security_note"), style = MaterialTheme.typography.bodySmall, color = SiowColors.Muted)
                    }

                    Spacer(Modifier.height(18.dp))

                    // Login / register segmented switch
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .background(SiowColors.Surface2, RoundedCornerShape(16.dp))
                            .padding(4.dp),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        SegmentButton(tr("connect.login_tab"), tab == "login", Modifier.weight(1f)) { tab = "login" }
                        SegmentButton(tr("connect.register_tab"), tab == "register", Modifier.weight(1f)) { tab = "register" }
                    }
                    Spacer(Modifier.height(14.dp))

                    AnimatedVisibility(
                        visible = registering,
                        enter = fadeIn() + expandVertically(),
                        exit = fadeOut() + shrinkVertically(),
                    ) {
                        Column {
                            SiowField(
                                value = displayName,
                                onValueChange = { displayName = it.take(32) },
                                label = tr("connect.display_name"),
                                enabled = !busy,
                                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Spacer(Modifier.height(10.dp))
                        }
                    }
                    SiowField(
                        value = username,
                        onValueChange = { username = it.take(32) },
                        label = tr("connect.username"),
                        enabled = !busy,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(10.dp))
                    SiowField(
                        value = password,
                        onValueChange = { password = it.take(128) },
                        label = tr("connect.password"),
                        enabled = !busy,
                        keyboardType = KeyboardType.Password,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { if (canSubmit) submit() else focus.clearFocus() }),
                        visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                        trailingIcon = {
                            IconButton(onClick = { showPassword = !showPassword }) {
                                Icon(
                                    if (showPassword) Icons.Default.VisibilityOff else Icons.Default.Visibility,
                                    contentDescription = tr("connect.password"),
                                    tint = SiowColors.Muted,
                                    modifier = Modifier.size(20.dp),
                                )
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    AnimatedVisibility(
                        visible = registering,
                        enter = fadeIn() + expandVertically(),
                        exit = fadeOut() + shrinkVertically(),
                    ) {
                        Column {
                            Spacer(Modifier.height(10.dp))
                            SiowField(
                                value = invite,
                                onValueChange = { invite = it.take(300) },
                                label = tr("connect.invite"),
                                placeholder = tr("connect.invite_hint"),
                                enabled = !busy,
                                keyboardType = KeyboardType.Uri,
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Done),
                                keyboardActions = KeyboardActions(onDone = { if (canSubmit) submit() }),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }

                    val err = state.loginError
                    if (!err.isNullOrBlank()) {
                        Spacer(Modifier.height(12.dp))
                        InlineError(err)
                    }
                    Spacer(Modifier.height(16.dp))
                    SiowButton(
                        text = if (tab == "login") tr("connect.sign_in") else tr("connect.create_account"),
                        onClick = { submit() },
                        enabled = canSubmit,
                        loading = busy,
                        modifier = Modifier.fillMaxWidth().height(52.dp),
                    )
                    Spacer(Modifier.height(12.dp))
                    Text(
                        tr("connect.remember"),
                        style = MaterialTheme.typography.bodySmall,
                        color = SiowColors.Muted,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
            Spacer(Modifier.height(18.dp))
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(bottom = 18.dp),
            ) {
                Box(Modifier.size(5.dp).clip(CircleShape).background(SiowColors.Outline))
                Text(
                    "Siow for Android ${BuildConfig.VERSION_NAME}",
                    style = MaterialTheme.typography.labelSmall,
                    color = SiowColors.Muted,
                )
                Box(Modifier.size(5.dp).clip(CircleShape).background(SiowColors.Outline))
            }
        }
    }
}

@Composable
fun SegmentButton(text: String, selected: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val shape = RoundedCornerShape(12.dp)
    Box(
        modifier = modifier
            .heightIn(min = 44.dp)
            .clip(shape)
            .background(if (selected) SiowColors.Accent else Color.Transparent, shape)
            .selectable(selected = selected, role = Role.Tab, onClick = onClick)
            .padding(horizontal = 6.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            style = MaterialTheme.typography.labelLarge,
            color = if (selected) SiowColors.AccentInk else SiowColors.TextDim,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            textAlign = TextAlign.Center,
            maxLines = 2,
            lineHeight = 16.sp,
        )
    }
}

@Composable
fun LangSwitch(lang: String, onChange: (String) -> Unit, modifier: Modifier = Modifier) {
    Row(
        modifier
            .clip(RoundedCornerShape(50))
            .background(SiowColors.Surface.copy(alpha = 0.85f))
            .padding(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        for ((code, labelKey) in listOf("fa" to "persian", "en" to "english")) {
            val selected = lang == code
            val shape = RoundedCornerShape(50)
            Box(
                Modifier
                    .height(38.dp)
                    .clip(shape)
                    .background(if (selected) SiowColors.Accent else Color.Transparent, shape)
                    .selectable(selected = selected, role = Role.Tab) { if (!selected) onChange(code) }
                    .padding(horizontal = 13.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    tr(labelKey),
                    style = MaterialTheme.typography.labelMedium,
                    color = if (selected) SiowColors.AccentInk else SiowColors.TextDim,
                    fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                    maxLines = 1,
                )
            }
        }
    }
}
