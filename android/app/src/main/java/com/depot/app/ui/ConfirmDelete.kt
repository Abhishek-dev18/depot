package com.depot.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.depot.app.service.ReceivedFile
import com.depot.app.ui.components.BottomSheet
import com.depot.app.ui.components.SheetButton
import com.depot.app.ui.components.SheetKicker
import com.depot.app.ui.theme.DepotColors
import com.depot.app.ui.theme.DepotType

/** Kept somewhere other than inside this app, so clearing it loses nothing. */
fun ReceivedFile.hasOtherCopy(): Boolean = savedAs != null || where?.startsWith("/") != true

/**
 * Asked before a received file is deleted that has not been kept. Until
 * KEEP is used the copy in this app is the only one on the phone, and a
 * stray swipe was enough to lose it.
 */
@Composable
fun ConfirmDelete(files: List<ReceivedFile>, onDelete: () -> Unit, onClose: () -> Unit) {
    val atRisk = files.filterNot { it.hasOtherCopy() }
    val one = atRisk.singleOrNull()
    BottomSheet(onDismiss = onClose) {
        SheetKicker("DELETE", color = DepotColors.Red)
        Text(
            if (one != null) "Delete ${one.name}?" else "Delete ${atRisk.size} files?",
            style = DepotType.Title,
            color = DepotColors.Ink,
            modifier = Modifier.padding(top = 10.dp),
        )
        Text(
            if (one != null) {
                "It has not been saved to Downloads, so this deletes the only copy on this phone. " +
                    "Tap KEEP on it first if you want it."
            } else {
                "They have not been saved to Downloads, so this deletes the only copies on this phone. " +
                    "Tap KEEP first on any you want."
            },
            style = DepotType.Body,
            color = DepotColors.Ink2,
            modifier = Modifier.padding(top = 8.dp, bottom = 20.dp),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(9.dp)) {
            SheetButton("Delete", primary = false, onClick = onDelete, modifier = Modifier.weight(1f))
            SheetButton("Cancel", primary = true, onClick = onClose, modifier = Modifier.weight(1f))
        }
    }
}
