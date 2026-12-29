package com.yangxia.app

import com.yangxia.app.data.matchesCoursePlayback
import com.yangxia.app.player.*
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CoursePlaybackTest {
    private val course = CourseDto(coaching = CoachingDto(speech = "digits"))
    private val settings = PlaybackSettingsDto(breathLead = JsonPrimitive(2), breathAfter = "pluck")
    private val rep = EventViewDto(breath = "inhale", lead = true, rep = RepDto(1, 12), tempo = "down")
    private val direction = TimelineEventDto(time = 1.0, state = "action", isCountJumpBeat = true,
        voice = "吸", voiceTokens = listOf("吸"), view = rep,
        screenCount = 1)
    private val continued = TimelineEventDto(time = 2.0, state = "action", view = rep.copy(lead = false))
    private val digits = direction.copy(voice = "1", voiceTokens = listOf("1"), screenCount = null,
        view = rep.copy(lead = false), breathPluck = BreathPluckDto("inhale"))
    private fun plan(first: TimelineEventDto, second: TimelineEventDto = continued, mode: String? = "separate") =
        PlayerPlanResultDto(course, settings, timeline = TimelineDto(listOf(first, second)), speech = mode)
    private val explicit = """{"breathLead":2}"""

    @Test fun explicitTwoAndAutomaticTwoAreDifferentSources() {
        val auto = plan(digits, mode = "digits")
        assertTrue(auto.matchesCoursePlayback(course, null))
        assertFalse(auto.matchesCoursePlayback(course, explicit))
        assertTrue(auto.matchesCoursePlayback(course, """{"countTiming":"on-up"}"""))
        assertFalse(auto.matchesCoursePlayback(course, """{"countTiming":"on-rep"}"""))
        assertFalse(auto.copy(speech = null).matchesCoursePlayback(course, null))
        assertTrue(plan(direction).matchesCoursePlayback(course, explicit))
        assertFalse(plan(direction).matchesCoursePlayback(course, "{}"))
        val old = CourseDto()
        val merged = digits.copy(voice = "1，吸", voiceTokens = listOf("1", "吸"))
        assertTrue(plan(merged, mode = null).copy(course = old).matchesCoursePlayback(old, null))
        assertFalse(plan(merged, mode = "digits").matchesCoursePlayback(course, null))
    }

    @Test fun countStaysOnScreenForTheWholeGuidedRepAndResumesAtThree() {
        for (bad in listOf(direction.copy(screenCount = null), direction.copy(screenCount = 2),
            direction.copy(isTimedMode = true), direction.copy(voiceTokens = listOf("吸", "1")),
            direction.copy(voice2 = SecondVoiceDto("1", listOf("1"), 1.0)),
            direction.copy(screenCount = null, voice2 = SecondVoiceDto("1", listOf("1"), .5)),
            digits, digits.copy(screenCount = 1))) {
            assertFalse(plan(bad).matchesCoursePlayback(course, explicit))
        }
        assertFalse(plan(direction, continued.copy(voice = "1", voiceTokens = listOf("1")))
            .matchesCoursePlayback(course, explicit))
        val lastSide = continued.copy(screenCount = 2, isCountJumpBeat = true,
            view = continued.view.copy(rep = RepDto(2, 12), side = "右侧"))
        assertTrue(plan(lastSide).matchesCoursePlayback(course, explicit))
        val third = digits.copy(voice = "3", voiceTokens = listOf("3"), view = digits.view.copy(rep = RepDto(3, 12)))
        assertTrue(plan(third).matchesCoursePlayback(course, explicit))
        assertFalse(plan(third.copy(voiceTokens = listOf("2"))).matchesCoursePlayback(course, explicit))
        assertFalse(plan(third.copy(screenCount = 3, voice = null, voiceTokens = null)).matchesCoursePlayback(course, explicit))
        val ending = third.copy(voice = "11", voiceTokens = listOf("10_short", "1"),
            view = digits.view.copy(rep = RepDto(11, 11)), isSetFinalRep = true,
            voice2 = SecondVoiceDto("本组完成", listOf("本组完成"), .8))
        assertTrue(plan(ending).matchesCoursePlayback(course, explicit))
        assertFalse(plan(ending.copy(isSetFinalRep = false)).matchesCoursePlayback(course, explicit))
        assertFalse(plan(ending.copy(voice2 = SecondVoiceDto("1", listOf("1"), .8))).matchesCoursePlayback(course, explicit))
    }

    @Test fun countdownKeepsItsOwnDirectionAndTheIntervalsBetweenChanges() {
        val timed = course.copy(blocks = listOf(CourseBlockDto(items = listOf(CourseItemDto(mode = "timed", duration = 30)))),
            coaching = course.coaching!!.copy(timedFloor = "pluck"))
        val four = digits.copy(isTimedMode = true, voice = "4", voiceTokens = listOf("4"),
            view = EventViewDto(secLeft = 4, breath = "inhale"))
        val three = four.copy(voice = "3", voiceTokens = listOf("3"), breathPluck = null, view = four.view.copy(secLeft = 3))
        val two = four.copy(voice = "2", voiceTokens = listOf("2"), breathPluck = BreathPluckDto("exhale"),
            view = EventViewDto(secLeft = 2, breath = "exhale"))
        fun valid(row: TimelineEventDto) = plan(row, three, "digits").copy(course = timed).matchesCoursePlayback(timed, null)
        assertTrue(valid(four))
        assertTrue(valid(two))
        assertFalse(valid(four.copy(breathPluck = null)))
        assertFalse(valid(two.copy(breathPluck = four.breathPluck)))
        assertFalse(valid(two.copy(voice = null, voiceTokens = null)))
        assertFalse(valid(three.copy(breathPluck = four.breathPluck)))
    }

    @Test fun trainingCannotReuseUnprotectedOrOrdinarySettings() {
        val source = course.copy(coaching = CoachingDto(speech = "separate", training = true, prefs = buildJsonObject {
            put("breathLead", "all"); put("breathAfter", "pluck")
        }))
        val wrong = plan(direction).copy(course = source)
        assertFalse(wrong.matchesCoursePlayback(source, null))
        val valid = wrong.copy(effectiveSettings = settings.copy(breathLead = JsonPrimitive("all")))
        assertTrue(valid.matchesCoursePlayback(source, """{"breathLead":0}"""))
        assertFalse(valid.copy(speech = "digits").matchesCoursePlayback(source, explicit))
    }
}
