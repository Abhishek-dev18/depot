package com.depot.app.service

import android.Manifest
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import com.depot.app.MainActivity
import com.depot.app.R
import com.depot.app.ui.components.formatBytes

/**
 * Says that a file has arrived, to someone not looking at the app.
 *
 * One notification for everything since they last looked, growing as more
 * arrives: ten photographs are one event, not ten.
 */
object ArrivalNotice {

    private const val CHANNEL_ID = "depot.received"
    private const val NOTIFICATION_ID = 2
    private const val LINES = 6

    private val unseen = ArrayList<Pair<String, Long>>()

    @Synchronized
    fun arrived(context: Context, name: String, size: Long) {
        if (onScreen()) return
        unseen += name to size
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Files received", NotificationManager.IMPORTANCE_DEFAULT),
        )
        val open = PendingIntent.getActivity(
            context,
            2,
            Intent(context, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val title = if (unseen.size == 1) "$name received" else "${unseen.size} files received"
        val text = if (unseen.size == 1) "${formatBytes(size)} · Tap to open Depot" else "Latest: $name"
        val style = Notification.InboxStyle().also { s ->
            for ((n, bytes) in unseen.takeLast(LINES).reversed()) s.addLine("$n · ${formatBytes(bytes)}")
            if (unseen.size > LINES) s.setSummaryText("and ${unseen.size - LINES} more")
        }
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(text)
            .setContentIntent(open)
            .setAutoCancel(true)
            .apply { if (unseen.size > 1) setStyle(style) }
            .build()
        runCatching { manager.notify(NOTIFICATION_ID, notification) }
    }

    /** The app is open, and its own list says what arrived. */
    @Synchronized
    fun seen(context: Context) {
        unseen.clear()
        runCatching { context.getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID) }
    }

    /** Whether the app itself is showing, as opposed to only its service running. */
    private fun onScreen(): Boolean {
        val info = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(info)
        return info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }
}
