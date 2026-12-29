package com.yangxia.app

import com.yangxia.app.player.*
import com.yangxia.app.ui.screens.speechNotice
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

/** 合成排程，不从档案、周次或长标签推断本节课的声音。 */
class SpeechNoticeTest {
    private val item = CourseItemDto(name = "样例", sets = 3, reps = 3)
    private fun beat(n: Int, set: Int = 1, side: String? = null, voice: String? = "吸", guided: Boolean = true) =
        TimelineEventDto(state = "action", voice = voice, phaseGroup = "ex-0-set-$set", isCountJumpBeat = true,
            screenCount = n.takeIf { guided }, view = EventViewDto(rep = RepDto(n, 3), side = side))
    private fun plan(
        events: List<TimelineEventDto>, sample: CourseItemDto = item, speech: String? = "separate",
        lead: JsonPrimitive = JsonPrimitive(2), after: String = "pluck", rounds: Int? = null,
    ) = PlayerPlanResultDto(
        CourseDto(coaching = CoachingDto(speech = speech),
            blocks = listOf(CourseBlockDto(kind = if (rounds == null) "sets" else "circuit",
                rounds = rounds, items = listOf(sample)))),
        PlaybackSettingsDto(breathLead = lead, breathAfter = after), timeline = TimelineDto(events), speech = speech,
    )

    private val digits = (1..3).map { beat(it, voice = it.toString(), guided = false) }
    private val full = "全程领呼吸，次数只在屏幕上显示。"
    private val firstTwo = "每组前 2 次领呼吸，次数只在屏幕上显示。第 3 次起报数。"

    @Test fun sameLeadCountMeansDifferentThingsForDefaultAndExplicitPreference() {
        val automatic = plan(digits, speech = "digits", after = "quiet")
        assertEquals("逐次报数 · 每组前两次用换气提示音", speechNotice(automatic, 65))
        assertEquals("逐次报数 · 换气看屏幕", speechNotice(automatic, 0))
        val personal = plan(listOf(beat(1), beat(2, voice = null), digits.last()), after = "quiet")
            .copy(course = automatic.course)
        assertEquals(firstTwo, speechNotice(personal, 65))
    }

    @Test fun zeroStillCountsAndEnforcedCuesRemainVisible() {
        val unled = plan(digits, lead = JsonPrimitive(0))
        assertEquals("逐次报数 · 换气用提示音", speechNotice(unled, 65))
        assertEquals("逐次报数 · 换气看屏幕", speechNotice(unled, 0))
        assertEquals("逐次报数 · 换气看屏幕",
            speechNotice(unled.copy(effectiveSettings = unled.effectiveSettings.copy(breathAfter = "quiet")), 65))
    }

    @Test fun allSetsRoundsAndSidesShareOneNoticeEvenWithoutAVoiceOnTheCountBeat() {
        val events = (1..3).flatMap { set ->
            listOf("左侧", "右侧").flatMap { side ->
                listOf(beat(1, set, side), beat(2, set, side, null), beat(3, set, side, "本组完成"))
            }
        }
        for (lead in listOf(JsonPrimitive("all"), JsonPrimitive(3), JsonPrimitive(60))) {
            val p = plan(events, sample = item.copy(perSide = true), lead = lead, rounds = 3)
            assertEquals(full, speechNotice(p, 65))
        }
    }

    @Test fun completedAlternatingCountsUseTheOriginalTotalEvenOnTheNextSide() {
        val events = listOf(
            beat(1, side = "左腿配右手"), beat(2, side = "右腿配左手", voice = null),
            digits.last().copy(voice2 = SecondVoiceDto("本组完成", listOf("本组完成"), 1.0)),
        )
        assertEquals(firstTwo, speechNotice(plan(events, sample = item.copy(mode = "alternating")), 65))
    }

    @Test fun timedCountdownRemainsDistinctFromTrainingAndRest() {
        val timed = TimelineEventDto(state = "action", isTimedMode = true, voice = "4",
            breathPluck = BreathPluckDto("inhale"), view = EventViewDto(secLeft = 4))
        assertEquals("按秒倒数 · 保留换气提示", speechNotice(plan(listOf(timed), item.copy(mode = "timed")), 65))
        val reps = (1..3).map { beat(it) } + timed.copy(state = "rest")
        assertEquals(full, speechNotice(plan(reps, lead = JsonPrimitive("all")), 65))
        val mixed = plan(reps + timed, lead = JsonPrimitive("all"))
        assertEquals("全程领呼吸，次数只在屏幕上显示 · 按秒动作照常倒数", speechNotice(mixed, 65))
    }

    @Test fun legacyAndUnverifiablePlansNeverGetNewSpeechPromises() {
        assertEquals("原版课程 · 数字和呼吸可能连读", speechNotice(plan(emptyList(), speech = null), 65))
        val automatic = plan(digits, speech = "digits")
        assertNull(speechNotice(automatic.copy(speech = null), 65))
        assertNull(speechNotice(automatic.copy(speech = "unknown"), 65))
        assertNull(speechNotice(plan(emptyList()), 65))
        assertNull(speechNotice(plan(digits), 65))
        assertNull(speechNotice(plan(listOf(beat(1).copy(phaseGroup = "ex-1-set-1"))), 65))
        assertNull(speechNotice(plan(listOf(beat(1).copy(screenCount = 2))), 65))
        assertNull(speechNotice(plan(listOf(beat(3))), 65))
    }
}
