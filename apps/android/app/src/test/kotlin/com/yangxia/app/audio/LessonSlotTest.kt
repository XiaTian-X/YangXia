package com.yangxia.app.audio

import org.junit.Assert.*
import org.junit.Test

class LessonSlotTest {
    @Test fun failedStopBlocksBothTrainingAndAnotherPreviewUntilTheSameReaderTerminates() {
        val slot = LessonSlot()
        val first = Any()
        val second = Any()
        assertTrue(slot.stopCurrent())
        assertTrue(slot.begin(first) { false })
        assertFalse(slot.stopCurrent())
        assertFalse(slot.begin(second) { true })
        assertTrue(slot.owns(first))
        slot.finished(second)
        assertFalse(slot.stopCurrent())
        slot.finished(first)
        assertTrue(slot.stopCurrent())
    }

    @Test fun successfulRetryAllowsHandoffButLateNotificationCannotUnlockTheNewReader() {
        val slot = LessonSlot()
        val first = Any()
        val second = Any()
        var canStop = false
        slot.begin(first) {
            if (canStop) slot.finished(first)
            canStop
        }
        assertFalse(slot.stopCurrent())
        canStop = true
        assertTrue(slot.begin(second) { false })
        slot.finished(first)
        assertFalse(slot.stopCurrent())
        slot.finished(second)
        assertTrue(slot.stopCurrent())
    }
}
