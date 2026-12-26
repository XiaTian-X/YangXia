package com.yangxia.app

import com.yangxia.app.day.dayJson
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.service.WorkoutBreathCue
import com.yangxia.app.service.workoutBreathCue
import java.io.File
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.*
import org.junit.Test

class VoiceOpeningFloorTest {
    // 与三版试听相同的库内课。第三版仅为试听剪辑，不能把它当作新的播放设置。
    private val source = File("../../../contracts/fixtures/courses/ok-a18-home-w1-a.json").readText()
    private fun player() = QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() })
    private fun PlayerPlanResultDto.opening() =
        timeline.events.filter { it.state == "action" && it.itemIndex == 0 }.take(7)

    @Test fun originalAndDigitsOnlyKeepTheSameOpeningBeatsAndMeetAtThree() = runTest {
        player().use { p ->
            val normal = p.buildPlayerPlan(source).opening()
            val digits = p.buildPlayerPlan(source, "{}", """{"breathLead":0,"breathAfter":"pluck"}""").opening()
            for (beats in listOf(normal, digits)) {
                assertEquals(7, beats.size)
                beats.forEachIndexed { i, beat -> assertEquals(6.37 + i, beat.time, 0.00001) }
            }
            assertEquals(listOf("1，吸", null, "呼", "2，吸", null, "呼", "3"), normal.map { it.voice })
            assertEquals(listOf("1", null, null, "2", null, null, "3"), digits.map { it.voice })
            assertEquals(listOf("inhale", null, "exhale", "inhale", null, "exhale", "inhale"),
                digits.map { it.breathPluck?.direction })
            assertEquals(normal.last(), digits.last())
        }
    }

    @Test fun mutedTimedAndWholeCourseFloorsAreIndependentForBothCountTimings() = runTest {
        val base = dayJson.parseToJsonElement(source).jsonObject
        player().use { p ->
            for (whole in listOf(false, true)) {
                val course = buildJsonObject {
                    base.forEach { (key, value) -> put(key, value) }
                    putJsonObject("coaching") {
                        put("timedFloor", "pluck")
                        if (whole) put("floor", "pluck")
                    }
                }.toString()
                for (timing in listOf("on-up", "on-rep")) {
                    val prefs = """{"breathLead":2,"breathAfter":"quiet","countTiming":"$timing"}"""
                    val plan = p.buildPlayerPlan(course, "{}", prefs)
                    assertEquals(timing, plan.effectiveSettings.countTiming)
                    assertEquals(if (whole) "pluck" else "quiet", plan.effectiveSettings.breathAfter)
                    val opening = plan.opening()
                    assertEquals(listOf("1", if (timing == "on-up") "吸" else "呼"),
                        opening[if (timing == "on-up") 0 else 2].voiceTokens)
                    val timed = plan.timeline.events.filter { it.state == "action" && it.isTimedMode }.take(7)
                    val reverse = plan.timeline.events.filter { it.state == "action" && it.itemIndex == 2 }.take(5)
                    fun required(dir: String) = WorkoutBreathCue(dir, false, 15)
                    val inhale = required("inhale")
                    val exhale = required("exhale")
                    // 使用实际手机音量为零的分派规则，不能用打点或延续拍填补方向。
                    assertEquals(listOf(exhale, null, inhale, null, exhale, null, inhale),
                        timed.map { workoutBreathCue(plan, it, 0, true) })
                    assertEquals(if (whole) listOf(inhale, null, exhale, inhale, null, exhale, inhale) else List(7) { null },
                        opening.map { workoutBreathCue(plan, it, 0, true) })
                    assertEquals(if (whole) listOf(exhale, null, null, inhale, null) else List(5) { null },
                        reverse.map { workoutBreathCue(plan, it, 0, true) })
                    for (beat in opening + timed + reverse) {
                        if (beat.view.lead) assertNull(workoutBreathCue(plan, beat, 0, false))
                    }
                }
            }
        }
    }
}
