package com.depot.app.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import com.depot.app.MainActivity
import com.depot.app.R
import com.depot.app.storage.Settings

/**
 * Keeps the process alive while this Depot is listening.
 *
 * The session itself lives in DepotSession; this service exists only so
 * Android does not reclaim the process the moment the user switches away.
 * Android requires a visible notification for that privilege, which is the
 * right trade here anyway: a device quietly serving your files should say
 * so in the shade.
 */
class DepotService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                Settings.setStayOnline(this, false)
                DepotSession.stop()
                stopSelf()
                return START_NOT_STICKY
            }
            else -> {
                // No intent means Android killed the process to free memory
                // and has now brought the service back, so the address comes
                // from where it was saved.
                val url = intent?.getStringExtra(EXTRA_SIGNAL_URL) ?: Settings.signalUrl(this)
                // Android can refuse a start it did not get from the user.
                // That is a Depot that stays offline until the app is next
                // opened, which MainActivity puts right; it is not a crash.
                val allowed = runCatching { startForeground(NOTIFICATION_ID, buildNotification()) }.isSuccess
                if (!allowed || url.isBlank()) {
                    stopSelf()
                    return START_NOT_STICKY
                }
                Settings.setStayOnline(this, true)
                DepotSession.start(this, url)
            }
        }
        return START_STICKY
    }

    /**
     * Android has decided this service has run long enough and will crash
     * the app if it does not stop at once. The type declared in the manifest
     * has no such limit today; this is here so that acquiring one would mean
     * going offline rather than going down.
     */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }

    override fun onDestroy() {
        DepotSession.stop()
        super.onDestroy()
    }

    private fun buildNotification(): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            manager.createNotificationChannel(
                NotificationChannel(
                    CHANNEL_ID,
                    "Staying online",
                    // LOW: persistent and informational, not something to
                    // interrupt the user over.
                    NotificationManager.IMPORTANCE_LOW,
                ),
            )
        }

        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, DepotService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE,
        )

        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("Depot is online")
            .setContentText("Your linked browsers can reach this phone")
            .setSmallIcon(R.drawable.ic_notification)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "Go offline", stop).build())
            .build()
    }

    companion object {
        private const val CHANNEL_ID = "depot.listening"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_STOP = "com.depot.app.STOP"
        private const val EXTRA_SIGNAL_URL = "signalUrl"

        fun start(context: Context, signalUrl: String) {
            val intent = Intent(context, DepotService::class.java)
                .putExtra(EXTRA_SIGNAL_URL, signalUrl)
            context.startForegroundService(intent)
        }

        /**
         * Brings the terminal back if it was on when it was last heard of:
         * after a restart, an update, or Android having killed it.
         */
        fun resume(context: Context) {
            val url = Settings.signalUrl(context)
            if (!Settings.stayOnline(context) || url.isBlank() || DepotSession.isListening) return
            runCatching { start(context, url) }
        }

        fun stop(context: Context) {
            context.startService(
                Intent(context, DepotService::class.java).setAction(ACTION_STOP),
            )
        }
    }
}
