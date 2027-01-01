package com.siow.mobile

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color as AndroidColor
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.siow.mobile.data.AppState
import com.siow.mobile.data.Phase
import com.siow.mobile.data.Store
import com.siow.mobile.data.ToastKind
import com.siow.mobile.ui.ConnectScreen
import com.siow.mobile.ui.LocalLang
import com.siow.mobile.ui.MainScreen
import com.siow.mobile.ui.SiowBackdrop
import com.siow.mobile.ui.SiowBrandMark
import com.siow.mobile.ui.SiowColors
import com.siow.mobile.ui.SiowShapes
import com.siow.mobile.ui.SiowTheme
import com.siow.mobile.ui.ToastHost
import com.siow.mobile.ui.tr

class MainActivity : ComponentActivity() {

    private lateinit var store: Store
    private var pendingMicChannel: String? = null
    private var pendingEnableNotif = false
    private var autoNotifAsked = false

    /** Deep-link targets delivered through notification taps; consumed by MainScreen. */
    private var openChannelId by mutableStateOf<String?>(null)
    private var openDmId by mutableStateOf<String?>(null)

    private val micLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val cid = pendingMicChannel
        pendingMicChannel = null
        if (granted) {
            if (cid != null) store.joinVoice(cid)
        } else {
            store.toast(ToastKind.ERROR, store.str("err_mic_permission"))
            store.voice.onMicPermissionLost()
        }
    }

    private val notifLauncher = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        val userAsked = pendingEnableNotif
        pendingEnableNotif = false
        if (userAsked && !granted) {
            store.setNotificationsEnabled(false)
            store.toast(ToastKind.INFO, store.str("me.notifications_desc"))
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
        )
        super.onCreate(savedInstanceState)
        store = (application as SiowApp).container.store
        handleIntent(intent)
        setContent { SiowRoot() }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        if (::store.isInitialized) store.setForeground(true)
    }

    override fun onStop() {
        super.onStop()
        if (::store.isInitialized) store.setForeground(false)
    }

    private fun handleIntent(intent: Intent?) {
        if (intent == null) return
        val ch = intent.getStringExtra("open_channel_id")
        val dm = intent.getStringExtra("open_dm_id")
        if (!ch.isNullOrBlank()) openChannelId = ch
        if (!dm.isNullOrBlank()) openDmId = dm
        // Extras are one-shot; a recreated activity must not reopen old targets.
        intent.removeExtra("open_channel_id")
        intent.removeExtra("open_dm_id")
    }

    /** Asks for RECORD_AUDIO when needed, then joins the voice channel through the Store. */
    private fun joinVoiceWithPermission(channelId: String) {
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (granted) {
            store.joinVoice(channelId)
            return
        }
        pendingMicChannel = channelId
        try {
            micLauncher.launch(Manifest.permission.RECORD_AUDIO)
        } catch (_: Throwable) {
            pendingMicChannel = null
            store.toast(ToastKind.ERROR, store.str("err_mic_permission"))
        }
    }

    /** One-time automatic prompt (API 33+) and on-demand prompt from the settings toggle. */
    private fun requestNotificationPermission(fromUserToggle: Boolean) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (granted) return
        if (!fromUserToggle) {
            if (autoNotifAsked || !store.state.value.notificationsEnabled) return
            autoNotifAsked = true
            pendingEnableNotif = false
        } else {
            pendingEnableNotif = true
        }
        try {
            notifLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        } catch (_: Throwable) {
            pendingEnableNotif = false
            if (fromUserToggle) store.setNotificationsEnabled(false)
        }
    }

    @Composable
    private fun SiowRoot() {
        val state by store.state.collectAsState()
        val lang = state.language
        val direction = if (lang == "fa") LayoutDirection.Rtl else LayoutDirection.Ltr
        CompositionLocalProvider(LocalLayoutDirection provides direction, LocalLang provides lang) {
            SiowTheme {
                Surface(modifier = Modifier.fillMaxSize(), color = SiowColors.Bg) {
                    Box(Modifier.fillMaxSize()) {
                        SiowBackdrop()
                        AnimatedContent(
                            targetState = state.phase,
                            transitionSpec = { fadeIn(tween(240)) togetherWith fadeOut(tween(140)) },
                            label = "phase",
                        ) { phase ->
                            when (phase) {
                                Phase.BOOT -> BootScreen(state)
                                Phase.LOGIN -> ConnectScreen(store, state)
                                Phase.MAIN -> MainScreen(
                                    store = store,
                                    state = state,
                                    onJoinVoice = { cid -> joinVoiceWithPermission(cid) },
                                    onRequestNotifPermission = { fromToggle ->
                                        requestNotificationPermission(fromToggle)
                                    },
                                    pendingOpenChannel = openChannelId,
                                    pendingOpenDm = openDmId,
                                    onPendingOpenConsumed = {
                                        openChannelId = null
                                        openDmId = null
                                    },
                                )
                            }
                        }
                        ToastHost(
                            toasts = state.toasts,
                            onDismiss = { store.dismissToast(it) },
                            modifier = Modifier.align(Alignment.TopCenter).statusBarsPadding().padding(top = 6.dp),
                        )
                    }
                }
            }
        }
    }
}

/** Session restore / cold-start splash shown while the stored token is being validated. */
@Composable
private fun BootScreen(state: AppState) {
    Box(
        modifier = Modifier.fillMaxSize(),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            modifier = Modifier.padding(horizontal = 28.dp),
        ) {
            SiowBrandMark(size = 86.dp, corner = 27.dp)
            Spacer(Modifier.height(22.dp))
            Text(
                text = tr("app_name"),
                style = MaterialTheme.typography.displaySmall.copy(letterSpacing = 1.sp),
                color = SiowColors.Text,
                fontWeight = FontWeight.Bold,
            )
            Spacer(Modifier.height(6.dp))
            Text(
                text = tr("connect.subtitle"),
                style = MaterialTheme.typography.bodyMedium,
                color = SiowColors.TextDim,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(30.dp))
            Surface(
                shape = SiowShapes.Pill,
                color = SiowColors.Surface.copy(alpha = 0.9f),
                border = androidx.compose.foundation.BorderStroke(1.dp, SiowColors.OutlineSoft),
                tonalElevation = 0.dp,
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 12.dp),
                ) {
                    val server = state.session?.serverUrl ?: state.serverUrl
                    Text(
                        text = if (state.session != null) tr("connect.restoring_server", "server" to server) else tr("connect.restoring"),
                        style = MaterialTheme.typography.labelMedium,
                        color = SiowColors.TextDim,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(10.dp))
                    CircularProgressIndicator(color = SiowColors.Accent, strokeWidth = 2.dp, modifier = Modifier.size(22.dp))
                }
            }
        }
    }
}
