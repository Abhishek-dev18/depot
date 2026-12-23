package com.depot.app.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.depot.app.ui.components.ListRow
import com.depot.app.ui.components.SectionLabel
import com.depot.app.ui.theme.DepotColors
import com.depot.app.ui.theme.DepotType

/**
 * The two phone settings that decide whether a Depot is still reachable an
 * hour after its screen went dark.
 *
 * Neither can be changed from here, only shown and opened. The system list
 * is used rather than the one-tap permission dialog because Google Play
 * allows that dialog to few kinds of app, and asking for it is a reason to
 * be refused.
 */
@Composable
fun StayingOnline() {
    val context = LocalContext.current
    var unrestricted by remember { mutableStateOf(isUnrestricted(context)) }
    // Read again on the way back, which is when it may have changed.
    val open = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        unrestricted = isUnrestricted(context)
    }

    SectionLabel("STAYING ONLINE")
    Text(
        "Phones save battery by cutting off apps nobody is looking at, which is how this " +
            "one spends its day. Allow it here, or browsers will find it offline.",
        style = DepotType.Body.copy(fontSize = 13.sp),
        color = DepotColors.Ink3,
        modifier = Modifier.padding(bottom = 10.dp),
    )
    ListRow(
        name = if (unrestricted) "Battery use is unrestricted" else "Allow unrestricted battery use",
        meta = if (unrestricted) "NOTHING TO DO" else "FIND DEPOT IN THE LIST · DON'T OPTIMISE",
        metaColor = if (unrestricted) DepotColors.Ink3 else DepotColors.Amber,
        onClick = {
            runCatching { open.launch(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }
        },
    )
    makerSetting(Build.MANUFACTURER)?.let { setting ->
        ListRow(
            name = "Turn on $setting",
            meta = "OPENS THIS APP'S SETTINGS",
            onClick = {
                val details = Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.fromParts("package", context.packageName, null),
                )
                runCatching { open.launch(details) }
            },
        )
    }
}

private fun isUnrestricted(context: Context): Boolean =
    context.getSystemService(PowerManager::class.java)
        ?.isIgnoringBatteryOptimizations(context.packageName) == true

/**
 * What a phone maker calls its own background limit, which is separate from
 * Android's and applies even when that one is off. Null where there is none
 * known, so nobody is sent looking for a switch that does not exist.
 */
internal fun makerSetting(manufacturer: String): String? = when (manufacturer.lowercase()) {
    "xiaomi", "redmi", "poco" -> "Autostart"
    "oppo", "realme", "oneplus" -> "Auto launch"
    "vivo", "iqoo" -> "Autostart"
    "huawei", "honor" -> "Auto-launch"
    else -> null
}
