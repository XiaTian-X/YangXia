package com.yangxia.app

import com.yangxia.app.player.CourseBlockDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.CourseSourceDto
import com.yangxia.app.service.WORKOUT_CHANNEL_DESCRIPTION
import com.yangxia.app.service.WORKOUT_CHANNEL_NAME
import com.yangxia.app.service.WorkoutNotice
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.service.publicNotificationText
import com.yangxia.app.service.workoutNotice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class WorkoutNotificationTest {
    private val source = CourseSourceDto(product = "18-39岁-居家版", plan = "yangxia.plans/1", phase = "起始", day = "A")
    private val course = CourseDto(name = "私有课程名", source = source)
    private val playing = WorkoutSessionState(status = WorkoutPhaseStatus.PLAYING, profileCode = "示例代号",
        course = course, voicePin = "录音引用")
    private val paused = playing.copy(status = WorkoutPhaseStatus.PAUSED)

    @Test fun notificationNeverClaimsThatSoundIsAudible() {
        assertEquals("跟练状态", WORKOUT_CHANNEL_NAME)
        assertFalse(WORKOUT_CHANNEL_DESCRIPTION.contains("持续播报"))
        for (state in listOf(null, "muted", "systemText", "revoked", "playing", "finished")) {
            val session = playing.copy(voiceState = state, narrating = state == "playing")
            assertEquals(WorkoutNotice("养夏跟练 · 腿臀训练 · 力量", "正在跟练，点此返回养夏"), session.workoutNotice())
            assertEquals("正在跟练", session.status.publicNotificationText())
        }
        assertEquals(WorkoutNotice("已暂停 · 腿臀训练 · 力量", "跟练已暂停，点此返回养夏"), paused.workoutNotice())
    }

    @Test fun noProfileOrFreeTextEvenOnTheDetailedNotification() {
        val minimum = course.copy(source = source.copy(variant = "minimum-squat"),
            blocks = listOf(CourseBlockDto(items = listOf(CourseItemDto(name = "自填动作")))))
        for (c in listOf(course.copy(edited = true), course.copy(source = CourseSourceDto()), minimum)) {
            assertEquals("养夏跟练", playing.copy(course = c).workoutNotice().title)
            assertEquals("已暂停", paused.copy(course = c).workoutNotice().title)
        }
    }

    @Test fun onlyReturnToAppWhileChecksArePending() {
        val senior = paused.copy(course = CourseDto(age = "a65", name = "私有课程名"))
        val gear = paused.copy(gear = listOf("待核项目"))
        for ((session, action) in listOf(
            senior.copy(standPending = true) to "查看坐站起提示",
            senior to "回到养夏核对陪护",
            gear to "回到养夏核对器材",
            gear.copy(specificPending = 0) to "回到养夏核对热身",
        )) {
            assertEquals(action, session.workoutNotice().returnAction)
            assertEquals("跟练已暂停", session.status.publicNotificationText())
        }
    }

    @Test fun endingDoesNotClaimCompletionOrDiscloseTheStopReason() {
        val stopped = playing.finished(early = true).copy(stopReason = "停止原因", reportedSymptoms = setOf("chest"))
        assertEquals(WorkoutNotice("养夏跟练", "正在准备结束"), stopped.workoutNotice())
        assertEquals(WorkoutSessionState().workoutNotice(), stopped.workoutNotice())
    }
}
