package com.depot.app.transport

import android.content.Context
import android.net.wifi.WifiManager
import android.os.Build
import android.os.PowerManager
import java.util.concurrent.atomic.AtomicBoolean

/** Long enough for any real transfer, so a lost release cannot drain a battery for ever. */
private const val LONGEST_HOLD_MS = 2L * 60 * 60 * 1000

/**
 * Keeps the processor and the Wi-Fi radio at full attention while a file
 * is moving, and only then. Between beacons an idle radio sleeps, and the
 * delay that adds to every acknowledgement is what a transfer waits on.
 *
 * Returns what lets go again. Safe to call more than once.
 */
fun holdForTransfer(context: Context): () -> Unit {
    val app = context.applicationContext
    val cpu = runCatching {
        (app.getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "depot:transfer")
            .apply {
                setReferenceCounted(false)
                acquire(LONGEST_HOLD_MS)
            }
    }.getOrNull()
    val wifi = runCatching {
        // Low latency is only honoured with the screen on; the older mode
        // covers the screen being off where Android still has it.
        @Suppress("DEPRECATION")
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            WifiManager.WIFI_MODE_FULL_LOW_LATENCY
        } else {
            WifiManager.WIFI_MODE_FULL_HIGH_PERF
        }
        (app.getSystemService(Context.WIFI_SERVICE) as WifiManager)
            .createWifiLock(mode, "depot:transfer")
            .apply {
                setReferenceCounted(false)
                acquire()
            }
    }.getOrNull()

    val held = AtomicBoolean(true)
    return {
        if (held.compareAndSet(true, false)) {
            runCatching { if (cpu?.isHeld == true) cpu.release() }
            runCatching { if (wifi?.isHeld == true) wifi.release() }
        }
    }
}
