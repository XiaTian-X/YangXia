package com.yangxia.app

import com.yangxia.app.player.*
import com.yangxia.app.service.PlayedSets
import com.yangxia.app.service.workoutBreathCue
import org.junit.Assert.*
import org.junit.Test

class PlaybackEndingTest {
    private val squat = CourseItemDto(name = "徒手深蹲", sets = 1, reps = 15)
    private val last = TimelineEventDto(
        time = 44.0, state = "action", cueType = "rep", isSetFinalRep = true,
        phaseGroup = "ex-0-set-1", isCountJumpBeat = true,
        voice = "15，全部完成", voiceTokens = listOf("10_short", "5", "全部完成"),
        view = EventViewDto(rep = RepDto(15, 15), breath = "exhale"),
        breathPluck = BreathPluckDto("exhale"), label = "🔔 第 15 次完成",
        breathText = "🔔 完成一次", srtText = "🏆 全部完成！(徒手深蹲 15/15)",
    )

    private fun plan(end: TimelineEventDto, item: CourseItemDto = squat, circuit: Boolean = false): PlayerPlanResultDto {
        val block = if (circuit) CourseBlockDto(kind = "circuit", rounds = 3, items = listOf(item))
            else CourseBlockDto(items = listOf(item))
        return PlayerPlanResultDto(
            course = CourseDto(blocks = listOf(block)), effectiveSettings = PlaybackSettingsDto(),
            timeline = TimelineDto(events = listOf(end), stages = listOf(StageDto(end.phaseGroup, "末项")), totalDuration = 47.23),
        )
    }

    @Test fun combinedNumberSurvivesWithoutAnnouncingCompletionOrChangingTheEarnedSet() {
        val original = plan(last)
        val playable = original.forPlayback()
        val events = playable.timeline.events
        assertEquals(last.copy(
            label = "第 15 次", breathText = "最后一次", voice = "15", voiceTokens = listOf("10_short", "5"),
            srtText = "【徒手深蹲 · 第1/1组】第 15/15 次",
        ), events.single())
        assertSame(last, original.timeline.events.single())
        assertSame(playable, playable.forPlayback())
        assertEquals(original.timeline.totalDuration, playable.timeline.totalDuration, 0.0)
        assertEquals(emptySet<Int>(), PlayedSets().finish(events, 44.5))
        assertEquals(setOf(0), PlayedSets().finish(events, 45.0))
        assertEquals(emptySet<Int>(), PlayedSets().jump(events, 44.5, 1).finish(events, 47.0))
        assertEquals(setOf(0), PlayedSets().jump(events, 45.0, 0).finish(events, 47.0))
        val frame = LiveViewMath.liveFrame(playable.course, playable.timeline, 0, 44.5)
        assertFalse(frame.phase.contains("完成"))
        assertTrue(frame.phase.contains("15"))
        assertEquals("exhale", workoutBreathCue(playable, events.single(), 65, false)?.direction)
    }

    @Test fun numberAlreadySpokenAtStartDoesNotRepeatAndBreathIsKept() {
        val first = last.copy(time = 42.0, cueType = "click", isSetFinalRep = false, voice = "15", voiceTokens = listOf("10_short", "5"))
        val old = last.copy(voice = "全部完成", voiceTokens = listOf("全部完成"), breathText = "呼气", isCountJumpBeat = false)
        val sample = plan(old)
        val fixed = sample.copy(timeline = sample.timeline.copy(events = listOf(first, old))).forPlayback().timeline.events
        assertSame(first, fixed.first())
        assertNull(fixed.last().voice)
        assertNull(fixed.last().voiceTokens)
        assertEquals("呼气", fixed.last().breathText)
        assertEquals(last.breathPluck, fixed.last().breathPluck)
    }

    @Test fun alternatingCountUsesTheTotalAndOnlyOneClosingBeat() {
        val item = CourseItemDto(mode = "alternating", name = "交替", reps = 12, sets = 1, alternate = AlternateDto("左侧"))
        val old = last.copy(voice = "24，全部完成", voiceTokens = listOf("2", "10_short", "4", "全部完成"),
            label = "全部完成", view = EventViewDto(rep = RepDto(24, 24), done = true), beatDur = 1.95)
        val events = plan(old, item).forPlayback().timeline.events
        assertEquals("24", events.single().voice)
        assertEquals(listOf("2", "10_short", "4"), events.single().voiceTokens)
        assertEquals("两侧各 12 次", events.single().label)
        assertEquals("【交替 · 第1/1组】两侧各 12 次（共 24 次）", events.single().srtText)
        assertEquals(setOf(0), PlayedSets().finish(events, 44.0))
    }

    @Test fun timedCircuitUsesRoundsAndKeepsItsImmediateSettlement() {
        val item = CourseItemDto(mode = "timed", name = "平板支撑", duration = 30)
        val old = last.copy(voice = "全部完成", voiceTokens = listOf("全部完成"), tag = "平板支撑 (第 3/3 轮完成)",
            isTimedMode = true, view = EventViewDto(secLeft = 0, done = true))
        val events = plan(old, item, circuit = true).forPlayback().timeline.events
        assertEquals("平板支撑 (第 3/3 轮)", events.single().tag)
        assertEquals("平板支撑 · 计时结束", events.single().label)
        assertEquals("【平板支撑 · 第3/3轮】计时结束（30 秒）", events.single().srtText)
        assertNull(events.single().voiceTokens)
        assertNull(events.single().voice)
        assertEquals(setOf(0), PlayedSets().finish(events, 44.0))
    }

    @Test fun neverReplaceOtherGroupsNarrationOrAmbiguousData() {
        for (ev in listOf(
            last.copy(voice = "15，本组完成", voiceTokens = listOf("10_short", "5", "本组完成")),
            last.copy(state = "explain", narration = "全部完成"),
            last.copy(cueType = "count-go"), last.copy(isSetFinalRep = false),
            last.copy(voice = "14，全部完成"), last.copy(itemIndex = 1),
        )) {
            val sample = plan(ev)
            assertSame(sample, sample.forPlayback())
        }
    }
}
