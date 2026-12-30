package com.yangxia.app

import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import com.yangxia.app.ui.screens.*
import java.io.File
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class RecoveryMotionVoiceTest {
    private val positions by lazy {
        val raw = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText())
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject
            .getValue("18-39岁-居家版")
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).stretches.getValue("rest").ordered()
    }

    private var canStop = true

    @After fun release() {
        canStop = true
        assertTrue(stopRecoveryVoice())
    }

    @Test fun onlyTheOriginalClosingExpandsTheIndependentChildPoseWithoutItsTimer() {
        val child = positions[15].step
        val closing = positions[16].step
        val action = child.name + "。" + child.text.substringBefore("。") + "。"
        assertEquals("婴儿式。跪坐，上身趴下双臂前伸，额头触地。", action)
        val expected = closing.text.replace("婴儿式的姿势照上一项。", action)
        assertEquals(expected, closingDirections(closing))
        val spoken = checkNotNull(recoveryLines(positions[16], alternativeAvailable = true)).explanation
        for (text in listOf(expected, spoken)) {
            assertTrue(action in text && "两项合计 4 分钟，自行换项。" in text)
            assertFalse("上一项" in text || "30 秒" in text || "背阔肌" in text)
        }
        assertTrue("吸气塌腰抬头、呼气弓背低头，各约 2 秒" in spoken)
        assertTrue("停住 30 秒" in checkNotNull(recoveryLines(positions[15])).explanation)
        for (p in positions.dropLast(1)) assertEquals(p.step.text, closingDirections(p.step))
        for (step in listOf(closing.copy(name = child.name), closing.copy(seconds = 30),
            closing.copy(perSide = true), closing.copy(text = "其他说明。" + closing.text),
            closing.copy(text = closing.text.replace("照上一项", "另见原文")))) {
            assertEquals(step.text, closingDirections(step))
        }
    }

    @Test fun onlyVisibleAlternativeButtonsAreNamedAndTheStopWarningIsIndependent() {
        for ((index, p) in positions.withIndex()) {
            val kneeling = index in listOf(6, 7, 13, 14, 15, 16)
            val visible = checkNotNull(recoveryLines(p, alternativeAvailable = true))
            val hidden = checkNotNull(recoveryLines(p))
            assertEquals(kneeling, "查看原文的替代做法" in visible.explanation)
            assertFalse("替代做法" in hidden.explanation)
            for (line in listOf(visible, hidden)) {
                assertEquals(kneeling, "跪着膝盖疼就停下。" in line.explanation)
                assertFalse("注意事项" in line.explanation || "替代" in line.release)
            }
            assertEquals(hidden.release, visible.release)
        }
    }

    @Test fun onlyTheTwoExplicitSecondExamplesChangeTheirLabelsAndCues() {
        assertEquals(17, positions.size)
        assertEquals(listOf(5, 14), positions.indices.filter { recoverySwapsSides(positions[it]) })
        for (index in listOf(5, 14)) {
            val p = positions[index]
            val text = recoverySideText(p, p.step.text)
            val breathing = recoverySideText(p, p.step.breathing)
            val spoken = checkNotNull(recoveryLines(p)).explanation
            assertFalse(recoverySwapsSides(p.copy(side = 0)))
            assertFalse(recoverySwapsSides(p.copy(step = p.step.copy(perSide = false))))
            val action = if (index == 5) "左脚踝搭在右膝" else "左手从右手和身体之间穿过去"
            val cue = if (index == 5) "把右大腿拉向胸口" else "左手穿过去、左肩着地"
            assertTrue(action in text && action in spoken)
            assertTrue(cue in breathing && cue in spoken)
        }
    }

    @Test fun evenImmediateFailureStopsTheFigureOnceAndNeverRestartsIt() {
        val before = RecoveryReading.figureStopKey
        val visit = RecoveryReading { update ->
            object : RecoveryReadout {
                override fun start(text: String, volume: Int) {
                    assertEquals(before + 1, RecoveryReading.figureStopKey)
                    update(State.NO_VOICE)
                }
                override fun stop() = true
            }
        }
        visit.read("静音", 0)
        visit.read("", 1)
        assertEquals(before, RecoveryReading.figureStopKey)
        visit.read("本项", 40)
        assertEquals(State.NO_VOICE, visit.state)
        assertNull(RecoveryReading.active)
        assertTrue(stopRecoveryVoice())
        assertEquals(before + 1, RecoveryReading.figureStopKey)
    }

    @Test fun preparingFailedStopOldCallbacksAndSwitchingSidesCannotReleaseTheNextRequest() {
        val updates = mutableListOf<(State) -> Unit>()
        fun reader() = RecoveryReading { update ->
            updates.add(update)
            object : RecoveryReadout {
                override fun start(text: String, volume: Int) = Unit
                override fun stop() = canStop
            }
        }
        val first = reader()
        val next = reader()
        val base = RecoveryReading.figureStopKey
        first.read("本项", 40)
        assertEquals(base + 1, RecoveryReading.figureStopKey)
        canStop = false
        assertFalse(stopRecoveryVoice()) // 拖动和播放共用这一入口
        first.close()
        updates.first()(State.PLAYING)
        next.read("回位", 40)
        assertEquals(State.STOP_FAILED, first.state)
        assertEquals(base + 1, RecoveryReading.figureStopKey)
        canStop = true
        assertTrue(stopRecoveryVoice())
        first.read("过期", 40)
        next.read("回位", 40)
        assertEquals(2, updates.size)
        updates.first()(State.IDLE)
        assertSame(next, RecoveryReading.active)
        assertEquals(base + 2, RecoveryReading.figureStopKey)
        next.close()
        assertNull(RecoveryReading.active)
    }
}
