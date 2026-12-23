package com.depot.app.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Puts the Depot back online after the phone restarts or the app updates.
 *
 * Both end the process, and neither is the user asking for it to be off. A
 * file server that has to be reopened by hand after every restart is one
 * that is offline exactly when its owner is somewhere else.
 */
class RestartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> DepotService.resume(context)
        }
    }
}
