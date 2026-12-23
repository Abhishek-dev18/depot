package com.depot.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MakerSettingTest {
    @Test
    fun `names the switch whatever case the maker reports itself in`() {
        assertEquals("Autostart", makerSetting("Xiaomi"))
        assertEquals("Auto launch", makerSetting("realme"))
    }

    @Test
    fun `sends nobody looking for a switch their phone does not have`() {
        assertNull(makerSetting("Google"))
    }
}
