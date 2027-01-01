package com.siow.mobile.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.siow.mobile.MainActivity
import com.siow.mobile.R

class Notifier(private val context: Context) {

    companion object {
        const val CHANNEL_MESSAGES = "siow_messages"
        const val CHANNEL_CONNECTION = "siow_connection"
        const val NOTIF_CONNECTION_ID = 1001

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            if (nm.getNotificationChannel(CHANNEL_MESSAGES) == null) {
                val ch = NotificationChannel(
                    CHANNEL_MESSAGES,
                    context.getString(R.string.notification_channel_messages),
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Direct messages, mentions and new messages"
                    enableVibration(true)
                }
                nm.createNotificationChannel(ch)
            }
            if (nm.getNotificationChannel(CHANNEL_CONNECTION) == null) {
                val ch = NotificationChannel(
                    CHANNEL_CONNECTION,
                    context.getString(R.string.notification_channel_connection),
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "Keeps the Siow connection alive in the background"
                    setShowBadge(false)
                }
                nm.createNotificationChannel(ch)
            }
        }

        fun contentIntent(context: Context, channelId: String? = null, dmId: String? = null): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                if (channelId != null) putExtra("open_channel_id", channelId)
                if (dmId != null) putExtra("open_dm_id", dmId)
            }
            var flags = PendingIntent.FLAG_UPDATE_CURRENT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags = flags or PendingIntent.FLAG_IMMUTABLE
            return PendingIntent.getActivity(context, (channelId ?: dmId ?: "siow").hashCode(), intent, flags)
        }

        fun buildConnectionNotification(context: Context, text: String): Notification {
            ensureChannels(context)
            return NotificationCompat.Builder(context, CHANNEL_CONNECTION)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(context.getString(R.string.app_name))
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setContentIntent(contentIntent(context))
                .build()
        }
    }

    /** Updates the ongoing connection notification when the service is already in foreground. */
    fun updateConnection(notification: Notification) {
        try {
            val nm = context.getSystemService(NotificationManager::class.java)
            nm?.notify(NOTIF_CONNECTION_ID, notification)
        } catch (_: SecurityException) {
        } catch (_: Throwable) {
        }
    }

    fun canPostNotifications(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    fun notifyMessage(tag: String, title: String, body: String, channelId: String? = null, dmId: String? = null) {
        if (!canPostNotifications()) return
        ensureChannels(context)
        val notif = NotificationCompat.Builder(context, CHANNEL_MESSAGES)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(contentIntent(context, channelId, dmId))
            .build()
        try {
            NotificationManagerCompat.from(context).notify(tag.hashCode(), notif)
        } catch (_: SecurityException) {
        }
    }
}
