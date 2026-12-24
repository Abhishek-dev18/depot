package com.depot.app.storage

import android.net.Uri
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** What is shared must still be shared after the app has been closed. */
@RunWith(AndroidJUnit4::class)
class OfferStoreTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val bytes = ByteArray(5000) { it.toByte() }

    /** A file whose permission cannot be kept, as one shared from another app is. */
    private fun shared(): Uri = Uri.fromFile(File(context.cacheDir, "shared.bin").apply { writeBytes(bytes) })

    @After
    fun clean() {
        for (file in OfferStore.load(context)) file.release()
        OfferStore.save(context, emptyList())
    }

    @Test
    fun isStillThereNextTime() {
        val offered = OfferStore.take(context, shared())
        OfferStore.save(context, listOf(offered))
        File(context.cacheDir, "shared.bin").delete()

        val again = OfferStore.load(context).single()
        assertEquals(offered.name, again.name)
        assertEquals(5000L, again.size)
        assertArrayEquals(bytes, again.openStream().use { it.readBytes() })
    }

    @Test
    fun isGoneOnceItIsNoLongerShared() {
        val offered = OfferStore.take(context, shared())
        OfferStore.save(context, listOf(offered))
        offered.release()
        OfferStore.save(context, emptyList())
        assertTrue(OfferStore.load(context).isEmpty())
    }

    @Test
    fun leavesNoCopiesNothingRefersTo() {
        OfferStore.take(context, shared()) // offered, then the app was killed before it was saved
        OfferStore.load(context)
        assertFalse(File(context.filesDir, "offered").listFiles().orEmpty().any())
    }
}
