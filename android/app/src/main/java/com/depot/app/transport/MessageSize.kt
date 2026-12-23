package com.depot.app.transport

/**
 * How large one message on a data channel may be.
 *
 * SCTP negotiates this in the SDP and it is a hard limit: libwebrtc
 * enforces it by returning false from send(), so an oversized frame
 * vanishes. Its Java API does not say what was agreed, which held every
 * phone to the 64 KB that needs no agreement — and so to pieces averaging
 * 16 KB, a hundred thousand of them for a film. The SDP itself says, so
 * it is read from there.
 */

/** RFC 8831 §6.6 has every implementation take at least this. */
const val ASSUMED_MAX_MESSAGE = 64 * 1024

/** As far as a peer's own word is taken. The web side stops here too. */
private const val TRUSTED_CEILING = 256 * 1024

private val MAX_MESSAGE_LINE = Regex("^a=max-message-size:(\\d+)\\s*$", RegexOption.MULTILINE)

/** What the author of [sdp] will accept in one message. */
fun maxMessageBytes(sdp: String): Int {
    val stated = MAX_MESSAGE_LINE.find(sdp)?.groupValues?.get(1)?.toLongOrNull() ?: return ASSUMED_MAX_MESSAGE
    // Zero is RFC 8841's way of saying "any size".
    if (stated == 0L) return TRUSTED_CEILING
    return stated.coerceAtMost(TRUSTED_CEILING.toLong()).toInt()
}
