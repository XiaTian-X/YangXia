package com.yangxia.app

import com.yangxia.app.player.EventViewDto
import com.yangxia.app.player.TimelineEventDto
import com.yangxia.app.service.PlayedSets
import org.junit.Assert.assertEquals
import org.junit.Test

class PlayedSetsTest {
    @Test fun onlyFinishedBeatsSurviveJumpsAndReplays() {
        val e = TimelineEventDto(beatDur = 2.0, cueType = "rep", isSetFinalRep = true)
        val events = listOf(e, e.copy(time = 5.0), e.copy(time = 10.0, isTimedMode = true),
            e.copy(time = 15.0, view = EventViewDto(done = true)))
        var p = PlayedSets()
        assertEquals(emptySet<Int>(), p.finish(events, 1.99))
        p = p.jump(events, 1.99, 1)
        assertEquals(setOf(1), p.finish(events, 7.0))
        p = p.jump(events, 8.0, 0)
        assertEquals(setOf(1), p.finish(events, 0.0))
        assertEquals(setOf(0, 1), p.finish(events, 2.0))
        assertEquals(setOf(0, 1, 2), p.finish(events, 10.0))
        assertEquals(setOf(0, 1, 2, 3), p.finish(events, 15.0))
    }
}
