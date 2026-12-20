package com.yangxia.app

import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutBreathCue
import com.yangxia.app.service.workoutBreathCue
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class WorkoutBreathCueTest {
    private val ordinary = PlayerPlanResultDto(CourseDto(), PlaybackSettingsDto(), timeline = TimelineDto())
    private val floor = ordinary.copy(floor = "pluck")
    private val beat = TimelineEventDto(state = "action", voice = "2，吸", view = EventViewDto(lead = true, breath = "inhale"))

    @Test fun onlySilentMandatoryLeadGetsAReplacement() {
        assertNull(workoutBreathCue(ordinary, beat, 0, true))
        assertNull(workoutBreathCue(floor, beat, 15, false))
        assertEquals(WorkoutBreathCue("inhale", false, 15), workoutBreathCue(floor, beat, 0, true))
        val exhale = beat.copy(voice = "呼", view = EventViewDto(lead = true, breath = "exhale"))
        assertEquals(WorkoutBreathCue("exhale", false, 42), workoutBreathCue(floor, exhale, 42, true))
        assertNull(workoutBreathCue(floor, beat.copy(view = EventViewDto(breath = "inhale")), 15, true))
        assertNull(workoutBreathCue(floor, beat.copy(view = EventViewDto(lead = true)), 15, true))
        val rest = beat.copy(state = "rest", breathPluck = BreathPluckDto("exhale", true))
        assertEquals(WorkoutBreathCue("exhale", true, 15), workoutBreathCue(floor, rest, 0, true))
        assertEquals(WorkoutBreathCue("exhale", true, 0), workoutBreathCue(ordinary, rest, 0, true))
    }

    @Test fun timedFloorStaysLocalToTimedItems() {
        val timed = ordinary.copy(course = CourseDto(coaching = CoachingDto(timedFloor = "pluck")))
        assertNull(workoutBreathCue(timed, beat, 0, true))
        val hold = beat.copy(isTimedMode = true)
        assertEquals(15, workoutBreathCue(timed, hold, 0, true)?.volume)
        assertEquals(15, workoutBreathCue(timed, hold.copy(breathPluck = BreathPluckDto("inhale")), 0, false)?.volume)
        assertNull(workoutBreathCue(timed, hold.copy(view = EventViewDto(breath = "exhale")), 0, true))
    }

    @Test fun practiceUsesOnlyTheStartOfEachPhase() {
        val head = TimelineEventDto(state = "breathing", isCountJumpBeat = true, voice = "呼",
            view = EventViewDto(practice = PracticeDto(phase = "exhale")))
        assertEquals(WorkoutBreathCue("exhale", false, 15), workoutBreathCue(ordinary, head, 0, true))
        assertNull(workoutBreathCue(ordinary, head, 0, false))
        assertNull(workoutBreathCue(floor, head.copy(isCountJumpBeat = false), 0, true))
    }

    @Test fun recheckRuntimeEventsAfterApplyingLocalMute() = runTest {
        val json = """
            {"schema":"yangxia.course/1","id":"c_cuetest","name":"测试","age":"a18",
             "source":{"week":1,"product":"18-39岁-居家版"},
             "coaching":{"floor":"pluck","breathing":{"text":"测试","posture":"测试","count":2,"inhale":4,"exhale":6}},
             "blocks":[{"kind":"sets","items":[
                {"exercise":"squat","name":"测试","mode":"reps","sets":2,"reps":5,"tempo":{"start":"down","down":2,"up":1},"rest":30,"quote":["测试"]},
                {"exercise":"plank","name":"测试","mode":"timed","sets":1,"duration":20,"rest":30,"quote":["测试"]}
             ]}]}
        """.trimIndent()
        val local = QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use {
            it.buildPlayerPlan(json, "{}", null)
        }
        val cached = ServerPrecomputedTimelineProvider({ local }).buildPlayerPlan(json, "{}", null)
        for (plan in listOf(local, cached)) {
            val events = plan.timeline.events
            assertTrue(events.any { it.view.lead && it.voice?.contains("，") == true })
            assertTrue(events.any { it.view.lead && it.isTimedMode })
            assertEquals(4, events.count { it.view.practice != null && it.isCountJumpBeat })
            for (event in events) {
                val cue = workoutBreathCue(plan, event, 0, true)
                val expected = event.breathPluck?.direction ?: event.view.practice?.phase?.takeIf { event.isCountJumpBeat }
                    ?: event.view.breath?.takeIf { event.view.lead && event.state == "action" }
                assertEquals("换气拍 ${event.time}", expected, cue?.direction)
                if (cue != null) assertEquals(15, cue.volume)
            }
        }
    }
}
