package com.siow.mobile.service

import android.app.Notification
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.ServiceCompat
import com.siow.mobile.SiowApp
import com.siow.mobile.data.AppState
import com.siow.mobile.data.ConnStatus
import com.siow.mobile.data.Phase
import com.siow.mobile.data.Store
import com.siow.mobile.util.Strings
import com.siow.mobile.voice.VoiceUiState
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * Low-priority foreground service that keeps the WebSocket connection (and any
 * active voice call) alive while the app is in the background. It is an
 * explicit, user-visible opt-in (Me -> Stay connected in background) and posts
 * a silent, ongoing notification describing the connection state.
 */
class SiowConnectionService : Service() {

    companion object {
        const val ACTION_START = "com.siow.mobile.action.CONNECT_START"
        const val ACTION_STOP = "com.siow.mobile.action.CONNECT_STOP"
        private const val NOTIF_ID = Notifier.NOTIF_CONNECTION_ID

        fun start(context: Context) {
            val intent = Intent(context, SiowConnectionService::class.java).setAction(ACTION_START)
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
                else context.startService(intent)
            } catch (_: Throwable) {
                // Background foreground-service start may be restricted; the
                // in-process WebSocket still reconnects whenever allowed.
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, SiowConnectionService::class.java).setAction(ACTION_STOP)
            try {
                context.startService(intent)
            } catch (_: Throwable) {
                try {
                    context.stopService(Intent(context, SiowConnectionService::class.java))
                } catch (_: Throwable) {
                }
            }
        }
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    @Volatile
    private var foregroundStarted = false
    private var lastMicrophoneType = false

    private val container get() = (application as SiowApp).container

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopForegroundCompat()
            stopSelf()
            return START_NOT_STICKY
        }
        val store = container.store
        if (store.state.value.phase != Phase.MAIN) {
            stopForegroundCompat()
            stopSelf()
            return START_NOT_STICKY
        }
        Notifier.ensureChannels(this)
        val initial = buildNotification(store.state.value, container.store.voice.ui.value)
        try {
            // specialUse is only a framework FGS type on API 34+; on older
            // releases the manifest value is not a typed FGS and the two-arg
            // call is used instead.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val type = if (lastMicrophoneType) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                } else {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                }
                ServiceCompat.startForeground(this, NOTIF_ID, initial, type)
            } else {
                startForeground(NOTIF_ID, initial)
            }
            foregroundStarted = true
        } catch (_: Throwable) {
            // Missing FGS permission or restricted start: do not crash.
            stopSelf()
            return START_NOT_STICKY
        }

        if (!observing) {
            observing = true
            serviceScope.launch {
                combine(store.state, store.voice.ui) { s, v -> s to v }.collect { (s, v) ->
                    if (s.phase != Phase.MAIN) {
                        stopForegroundCompat()
                        stopSelf()
                        return@collect
                    }
                    val notif = buildNotification(s, v)
                    val wantsMic = v.joined || v.joining
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                            val type = if (wantsMic) {
                                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                            } else {
                                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
                            }
                            if (foregroundStarted && (type != lastForegroundType || wantsMic != lastMicrophoneType)) {
                                ServiceCompat.startForeground(this@SiowConnectionService, NOTIF_ID, notif, type)
                                lastForegroundType = type
                                lastMicrophoneType = wantsMic
                            } else {
                                lastMicrophoneType = wantsMic
                                if (!foregroundStarted) {
                                    ServiceCompat.startForeground(this@SiowConnectionService, NOTIF_ID, notif, type)
                                    lastForegroundType = type
                                    foregroundStarted = true
                                } else {
                                    container.notifier.updateConnection(notif)
                                }
                            }
                        } else {
                            lastMicrophoneType = wantsMic
                            container.notifier.updateConnection(notif)
                        }
                    } catch (_: Throwable) {
                    }
                }
            }
        }
        return START_STICKY
    }

    private var observing = false
    private var lastForegroundType = 0

    private fun buildNotification(s: AppState, v: VoiceUiState): Notification {
        val lang = s.language
        val server = s.server?.name?.ifEmpty { null } ?: s.session?.serverName?.ifEmpty { null } ?: "Siow"
        val text = when (s.connection.status) {
            ConnStatus.ONLINE -> {
                val voiceCh = v.roomChannelId?.let { id -> s.channels.firstOrNull { it.id == id }?.name }
                if ((v.joined || v.joining) && voiceCh != null) {
                    Strings.t(lang, "notify.voice_connected", "channel" to voiceCh)
                } else {
                    Strings.t(lang, "notify.connection_text", "server" to server)
                }
            }
            ConnStatus.CONNECTING -> Strings.t(lang, "notify.connecting_text", "server" to server)
            ConnStatus.RECONNECTING -> {
                if (v.desiredChannelId != null && !v.joined) Strings.t(lang, "voice.reconnecting")
                else Strings.t(lang, "notify.connecting_text", "server" to server)
            }
            ConnStatus.STOPPED -> Strings.t(lang, "notify.offline_text", "server" to server)
        }
        return Notifier.buildConnectionNotification(this, text)
    }

    private fun stopForegroundCompat() {
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Throwable) {
        }
        foregroundStarted = false
    }

    override fun onDestroy() {
        observing = false
        serviceScope.cancel()
        super.onDestroy()
    }
}
