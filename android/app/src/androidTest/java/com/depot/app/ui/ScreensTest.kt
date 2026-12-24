package com.depot.app.ui

import android.graphics.Bitmap
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.depot.app.service.OfferedSummary
import com.depot.app.service.ReceivedFile
import com.depot.app.storage.DeviceRecord
import com.depot.app.ui.theme.DepotTheme
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The home and settings screens, drawn and pressed. Each leaves a picture
 * among the test results, since how they look is half of what matters.
 */
@RunWith(AndroidJUnit4::class)
class ScreensTest {
    @get:Rule
    val compose = createComposeRule()

    private fun received(name: String, savedAs: String? = null) =
        ReceivedFile(name, 2_400_000, "Depot inbox", "/data/$name", System.currentTimeMillis(), savedAs)

    private val online = DepotUiState(
        signalUrl = "wss://depot.example.workers.dev/ws",
        listeningAs = "mCcD0example0identity0key0for0a0picture0000=",
        listeningSince = System.currentTimeMillis() - 5_000_000,
        devices = listOf(DeviceRecord("k1", "Work laptop", 1_760_000_000_000, System.currentTimeMillis(), false)),
        offeredFiles = listOf(OfferedSummary("Goa beach.jpg", 3_100_000), OfferedSummary("Rent agreement.pdf", 540_000)),
        sending = "Holiday film.mp4",
        sendingSince = System.currentTimeMillis() - 60_000,
        bytesSent = 420_000_000,
        bytesTotal = 1_600_000_000,
        receiving = "Slides.pptx",
        receivingFraction = 0.45f,
        receivedFiles = listOf(received("Report.pdf"), received("Photo.jpg", savedAs = "Photo.jpg")),
    )

    private fun picture(name: String) {
        compose.waitForIdle()
        val dir = InstrumentationRegistry.getArguments().getString("additionalTestOutputDir") ?: return
        File(dir).mkdirs()
        File(dir, "$name.png").outputStream().use {
            compose.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    @Composable
    private fun Home(state: DepotUiState, onRemove: (ReceivedFile) -> Unit = {}, onClear: () -> Unit = {}) {
        HomeScreen(
            state = state,
            onToggleListening = {},
            onOpenGrants = {},
            onPickFile = {},
            onOpenSettings = {},
            onDeviceClick = {},
            onLinkDevice = {},
            onOpenReceived = {},
            onSaveReceived = {},
            onRemoveReceived = onRemove,
            onClearReceived = onClear,
        )
    }

    @Test
    fun clearAllAsksWhileAnythingWouldBeLost() {
        var cleared = 0
        compose.setContent { DepotTheme(dark = false) { Home(online, onClear = { cleared++ }) } }
        picture("home-light")
        compose.onNodeWithText("CLEAR ALL").performScrollTo()
        picture("home-light-received")
        compose.onNodeWithText("CLEAR ALL").performClick()
        compose.onNodeWithText("Delete Report.pdf?").assertExists()
        picture("home-confirm")
        assertEquals("nothing goes before it is agreed to", 0, cleared)
        compose.onNodeWithText("Delete").performClick()
        compose.runOnIdle { assertEquals(1, cleared) }
    }

    @Test
    fun clearAllDoesNotAskWhenEverythingIsKept() {
        var cleared = 0
        val kept = online.copy(receivedFiles = listOf(received("Photo.jpg", savedAs = "Photo.jpg")))
        compose.setContent { DepotTheme(dark = true) { Home(kept, onClear = { cleared++ }) } }
        compose.onNodeWithText("CLEAR ALL").performScrollTo().performClick()
        compose.waitForIdle()
        compose.runOnIdle { assertEquals(1, cleared) }
    }

    @Test
    fun offlineOffersToGoOnline() {
        val offline = online.copy(
            listeningAs = null, listeningSince = null, sending = null, receiving = null, receivedFiles = emptyList(),
        )
        compose.setContent { DepotTheme(dark = true) { Home(offline) } }
        compose.onNodeWithText("Go online").assertExists()
        picture("home-offline-dark")
    }

    @Test
    fun settingsKeepServersUnderAdvanced() {
        compose.setContent {
            DepotTheme(dark = false) {
                SettingsScreen(
                    state = online,
                    onSignalUrlChange = {},
                    onTurnChange = {},
                    onNetworkPreference = {},
                    onThemePreference = {},
                    onToggleListening = {},
                    onBack = {},
                )
            }
        }
        picture("settings-light")
        compose.onNodeWithText("CONNECTION SERVER").assertDoesNotExist()
        compose.onNodeWithText("Show advanced settings").performScrollTo().performClick()
        compose.onNodeWithText("CONNECTION SERVER").performScrollTo()
        picture("settings-advanced")
    }
}
