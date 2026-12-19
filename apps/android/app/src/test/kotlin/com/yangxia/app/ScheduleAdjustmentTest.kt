package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.ui.screens.changeBrowserUrl
import org.junit.Assert.*
import org.junit.Test

class ScheduleAdjustmentTest {
    @Test fun sameActivityDoesNotReturnToOpenAfterARollback() {
        val day = "2026-11-02"
        val row = Assignment("lunch", day, "recovery", relaxId = "lunch", start = "12:30", end = "12:50")
        fun state(value: String?, done: Boolean = false) = DayState(day, "照常", Symptoms(), false,
            emptyList(), emptyList(), emptyList(), calendar = PlanCalendar(true, false,
                listOf(row.copy(activityState = value, completed = done)), pilot = true))
        assertFalse(coversAfterRestore(state(null), state("skipped")))
        assertFalse(coversAfterRestore(state(null), state("started")))
        assertTrue(coversAfterRestore(state("skipped"), state("started")))
        assertTrue(coversAfterRestore(state(null, true), state("started")))
    }

    @Test fun handoffContainsOnlyTheKnownSiteAndTheRoute() {
        assertEquals("https://example.test/server/#/reschedule", changeBrowserUrl("https://example.test/server/"))
        for (value in listOf("http://example.test", "https://user@example.test", "https://example.test/?id=1",
            "https://example.test/#/other", "https://example.test/root/../app")) assertNull(changeBrowserUrl(value))
    }

    @Test fun onlyAFullReadMayRestoreTheScheduleAfterHandoff() {
        val plan = PlanCalendar(true, false, emptyList(), pilot = true)
        val waiting = plan.copy(pendingChange = true)
        assertTrue(plan.withReceipt(waiting, emptyList(), false).pendingChange)
        assertFalse(plan.withReceipt(waiting, emptyList(), true).pendingChange)
        assertFalse(waiting.withReceipt(plan, emptyList(), false).pendingChange)
    }
}
