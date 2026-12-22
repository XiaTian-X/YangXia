package com.yangxia.app.ui.screens

import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.player.BreathingDto
import com.yangxia.app.player.CoachingDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CuesDto
import com.yangxia.app.player.EventViewDto
import com.yangxia.app.player.ManualStandDto
import com.yangxia.app.player.PracticeDto
import com.yangxia.app.player.ReminderDto
import com.yangxia.app.player.TimelineEventDto
import com.yangxia.app.service.isLessonHead
import com.yangxia.app.service.LessonIntro
import org.junit.Assert.*
import org.junit.Test

class BreathingLessonTest {
    private val original = BreathingDto(
        text = "测试正文", posture = "测试姿势",
        reminders = listOf(ReminderDto(text = "首条提醒"), ReminderDto(text = "末条提醒")),
    )

    @Test fun onlyTheCurrentAutomaticPartCanSupplyTheText() {
        val coaching = CoachingDto(training = true, breathing = original)
        val stand = ManualStandDto("stand", "手动卡", 1, 1, 1, 1, CuesDto(), emptyList())
        assertNull(CourseDto().automaticLesson())
        assertNull(CourseDto(coaching = coaching.copy(training = false)).automaticLesson())
        assertNull(CourseDto(coaching = coaching.copy(manualStand = stand)).automaticLesson())
        assertNull(CourseDto(coaching = coaching.copy(breathing = original.copy(text = ""))).automaticLesson())
        assertSame(original, CourseDto(coaching = coaching).automaticLesson())
        assertTrue(original.hasCompleteLesson())
        assertFalse(original.copy(posture = "").hasCompleteLesson())
        assertFalse(original.copy(reminders = null).hasCompleteLesson())
        assertFalse(original.copy(reminders = listOf(ReminderDto())).hasCompleteLesson())
    }

    @Test fun fallbackReasonsNeverClaimTheUserHeardTheLesson() {
        assertTrue(lessonHint(0, false, State.IDLE)!!.contains("静音"))
        assertTrue(lessonHint(1, true, State.IDLE)!!.contains("短口令"))
        assertTrue(lessonHint(30, false, State.NO_VOICE)!!.contains("中文"))
        assertTrue(lessonHint(30, false, State.ERROR)!!.contains("看文字"))
        assertTrue(lessonHint(30, false, State.STOP_FAILED)!!.contains("未能停止"))
        assertNull(lessonHint(30, false, State.IDLE))
    }

    @Test fun aLessonHeadMustNotBeConfusedWithARegularCueOrAnExerciseExplanation() {
        val first = PracticeDto(phase = "inhale", n = 1, of = 6, secLeft = 4)
        val event = TimelineEventDto(time = 0.08, state = "breathing", cueType = "up", narration = "原文",
            view = EventViewDto(practice = first), voice = "吸")
        assertTrue(event.isLessonHead())
        val intro = LessonIntro(event, false)
        assertTrue(intro.consume(event, true))
        assertFalse(intro.consume(event, true))
        assertFalse(LessonIntro(event, false).consume(event, false))
        assertFalse(LessonIntro(event, true).consume(event, true))
        assertFalse(LessonIntro(event, false).apply { clear() }.consume(event, true))
        assertFalse(LessonIntro(event, false).consume(event.copy(narration = "另一篇"), true))
        assertTrue(event.copy(voice = null).isLessonHead())
        assertFalse(event.copy(state = "explain").isLessonHead())
        assertFalse(event.copy(view = EventViewDto()).isLessonHead())
        assertFalse(event.copy(narration = null).isLessonHead())
        assertFalse(event.copy(cueType = "sub").isLessonHead())
        for (other in listOf(first.copy(phase = "exhale"), first.copy(n = 2))) {
            assertFalse(event.copy(view = EventViewDto(practice = other)).isLessonHead())
        }
    }
}
