package com.depot.app.transport

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MessageSizeTest {
    private fun sdp(line: String) = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n$line\r\na=sctp-port:5000\r\n"

    @Test
    fun readsWhatTheSdpSays() {
        assertEquals(262144, maxMessageBytes(sdp("a=max-message-size:262144")))
        assertEquals(100_000, maxMessageBytes(sdp("a=max-message-size:100000")))
    }

    @Test
    fun believesNothingEnormousAndAssumesTheLeast() {
        assertEquals(256 * 1024, maxMessageBytes(sdp("a=max-message-size:1073741823")))
        assertEquals(256 * 1024, maxMessageBytes(sdp("a=max-message-size:0")))
        assertEquals(ASSUMED_MAX_MESSAGE, maxMessageBytes(sdp("a=mid:0")))
    }

    @Test
    fun aLargeCeilingMeansFarFewerPieces() {
        val before = cdcParamsForAvg(64 * 1024 - 26, 64 * 1024 - 26)
        val now = cdcParamsForAvg(256 * 1024 - 26, 256 * 1024 - 26)
        assertTrue(now.avgSize >= before.avgSize * 4)
        assertTrue(now.maxSize <= 256 * 1024 - 26)
    }
}
