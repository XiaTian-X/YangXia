package com.yangxia.app.audio

import org.junit.Assert.*
import org.junit.Test

class NarrationChoiceTest {
    private fun online(allowed: () -> Boolean) = OnlineShortPlayback(
        "play", OnlineShortAudio(ShortVoiceBank(emptyMap(), timbre = "male", embedded = true), "one", "rules"), allowed,
    )

    @Test fun strictTextBlocksSystemActionNarrationButNeverSuppressesBreathingLesson() {
        val strict = NarrationChoice(true, null)
        assertFalse(strict.allowSystem("explain"))
        assertTrue(strict.allowSystem("breathing"))
        assertFalse(strict.allowTrack(false))
        assertTrue(strict.allowTrack(true))
        assertTrue(NarrationChoice(false, null).allowSystem("explain"))
    }

    @Test fun anExpiredShortCannotReturnMidSessionOrKeepAStrictPairAlive() {
        var allowed = true
        val short = online { allowed }
        val strict = NarrationChoice(true, short)
        val normal = NarrationChoice(false, short)
        assertTrue(strict.allowTrack(true))
        assertFalse(strict.allowTrack(false))
        allowed = false
        assertFalse(strict.allowTrack(true))
        assertTrue(normal.allowTrack(true))
        assertFalse(normal.allowTrack(false))
        allowed = true
        assertFalse(short.allowed())
        assertFalse(strict.allowTrack(true))
        assertTrue(online { true }.allowed())
    }

    @Test fun aFailedLeaseCheckNeverPermitsPlayback() {
        val ref = online { error("未能核对") }
        assertFalse(ref.allowed())
        assertFalse(NarrationChoice(true, ref).allowTrack(true))
    }
}
