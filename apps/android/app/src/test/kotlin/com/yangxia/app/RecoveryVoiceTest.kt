package com.yangxia.app

import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.StretchPosition
import com.yangxia.app.day.dayJson
import com.yangxia.app.ui.screens.*
import java.io.File
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

class RecoveryVoiceTest {
    private val product = "18-39岁-居家版"
    private val spec = File("../../../contracts/fixtures/data/rules.json").readText().let {
        val raw = dayJson.parseToJsonElement(it).jsonObject.getValue("readiness").jsonObject
            .getValue("byProduct").jsonObject.getValue(product)
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).copy(version = 1, week = 2)
    }
    private val rest = spec.stretches.getValue("rest")
    private val positions = rest.ordered()

    @Test fun everyPositionKeepsTheSourceClockAndItsOwnReturn() {
        assertEquals(listOf(10, 6, 1), stretchChapters(product, spec, rest, "rest").map { it.count })
        assertEquals(List(16) { 30 } + 240, positions.map { it.step.seconds })
        val expected = listOf("松手放下脚", "坐直", "松开", "髋退回来", "身体回正", "站回来", "转回来", "手收回来", "慢慢坐起")
        val lines = positions.map { checkNotNull(recoveryLines(it)) }
        for ((i, p) in positions.dropLast(1).withIndex()) {
            val line = lines[i]
            assertTrue(line.release.startsWith("吸气，" + expected[rest.steps.indexOf(p.step)]))
            assertTrue(line.explanation.contains("停住 30 秒"))
            assertTrue(line.explanation.contains("慢慢深呼吸"))
            assertFalse(line.release.contains("下一项"))
            assertFalse(line.release.contains("换侧"))
        }
        assertTrue(lines.last().explanation.contains("两项合计 4 分钟，自行换项"))
        assertTrue(lines.last().explanation.contains("吸气塌腰抬头、呼气弓背低头"))
        assertTrue(lines.last().release.contains("核对"))
        assertFalse(lines.last().release.contains("已完成"))
        for (l in lines) assertFalse(Regex("高血压|用药|已打卡|→|最后三次").containsMatchIn(l.explanation + l.release))
        assertEquals(positions, rest.ordered())
    }

    @Test fun oppositeExampleSwapsBothHandsAndTheStretchedSideOnlyWhereSpecified() {
        val lines = positions.map { checkNotNull(recoveryLines(it)).explanation }
        assertTrue(lines[4].contains("右脚踝搭在左膝"))
        assertTrue(lines[4].contains("左大腿") && lines[4].contains("右侧臀部"))
        assertTrue(lines[5].contains("左脚踝搭在右膝"))
        assertTrue(lines[5].contains("右大腿") && lines[5].contains("左侧臀部"))
        assertFalse(lines[5].contains("左大腿"))
        assertTrue(lines[13].contains("右手从左手") && lines[13].contains("右肩着地"))
        assertTrue(lines[14].contains("左手从右手") && lines[14].contains("左肩着地"))
        assertFalse(lines[14].contains("右肩着地"))
        assertTrue(lines[0].startsWith("第一侧。") && lines[1].startsWith("另一侧。"))
        assertFalse(Regex("[左右]手").containsMatchIn(lines[1]))
        for (i in listOf(6, 7, 13, 14, 15, 16)) assertTrue(lines[i].contains("膝盖疼就停下"))
    }

    @Test fun displayedTextAndBreathingSwapExactlyOnceInTheTwoDirectionalExamples() {
        for ((index, p) in positions.withIndex()) {
            val shown = recoverySideText(p, p.step.text)
            val breathing = recoverySideText(p, p.step.breathing)
            if (index == 5) {
                assertTrue(shown.contains("左脚踝搭在右膝") && shown.contains("左侧臀部"))
                assertTrue(breathing.contains("把右大腿拉向胸口"))
            } else if (index == 14) {
                assertTrue(shown.contains("左手从右手和身体之间穿过去，左肩着地"))
                assertTrue(breathing.contains("左手穿过去、左肩着地"))
            } else {
                assertEquals(p.step.text, shown)
                assertEquals(p.step.breathing, breathing)
            }
            assertEquals(p.step.text, recoverySideText(p, shown))
        }
    }

    @Test fun wrongSideUnknownTimingAndMissingReleaseCannotCreateAReading() {
        assertNull(recoveryLines(positions.first().copy(side = 0)))
        assertNull(recoveryLines(positions.last().copy(side = 1)))
        val step = positions.first().step
        for (changed in listOf(step.copy(name = "其他版本"), step.copy(seconds = 20),
            step.copy(perSide = false), step.copy(text = ""), step.copy(breathing = "略")))
            assertNull(recoveryLines(StretchPosition(changed, 1)))
        for (p in spec.stretches.getValue("A").ordered()) assertNull(recoveryLines(p))
    }

    private class Output(val report: (State) -> Unit) : RecoveryReadout {
        var acceptsStop = true
        val calls = mutableListOf<Pair<String, Int>>()
        var stops = 0
        override fun start(text: String, volume: Int) { calls.add(text to volume) }
        override fun stop(): Boolean { stops++; return acceptsStop }
    }
    private val requests = mutableListOf<Output>()
    private fun turn() = RecoveryReading { update -> Output(update).also(requests::add) }

    @After fun clear() {
        requests.forEach { it.acceptsStop = true }
        assertTrue(stopRecoveryVoice())
        assertNull(RecoveryReading.active)
    }

    @Test fun silentOrEmptyNeverStartsAndOldCompletionCannotClearNewReading() {
        val visit = turn()
        visit.read("文字", 0)
        visit.read("", 35)
        assertTrue(requests.isEmpty())
        visit.read("第一侧", 35)
        val first = requests.single()
        assertEquals(listOf("第一侧" to 35), first.calls)
        visit.read("重复点击", 70)
        assertEquals(1, requests.size)
        assertTrue(stopRecoveryVoice())
        assertEquals(1, first.stops)
        visit.read("回位", 42)
        for (state in listOf(State.PLAYING, State.NO_VOICE, State.ERROR, State.IDLE)) first.report(state)
        assertSame(visit, RecoveryReading.active)
        assertEquals(State.PREPARING, visit.state)
        requests.last().report(State.PLAYING)
        assertEquals(State.PLAYING, visit.state)
        requests.last().report(State.IDLE)
        assertNull(RecoveryReading.active)
        assertEquals(State.IDLE, visit.state)
    }

    @Test fun failureKeepsOnlyTextAndDoesNotStartTheNextRequest() {
        for (end in listOf(State.NO_VOICE, State.ERROR)) {
            val visit = turn()
            visit.read("原文", 1)
            requests.last().report(end)
            assertNull(RecoveryReading.active)
            assertTrue(lessonHint(1, false, visit.state)!!.contains("文字"))
            visit.close()
            visit.read("旧页", 1)
            assertNull(RecoveryReading.active)
        }
        assertEquals(2, requests.size)
    }

    @Test fun refusingStopDoesNotReleaseTheSlotOrAllowDelayedReplayAfterExit() {
        val old = turn()
        old.read("本项", 60)
        val pending = requests.single()
        pending.report(State.PLAYING)
        pending.acceptsStop = false
        assertFalse(stopRecoveryVoice())
        pending.report(State.PLAYING)
        assertEquals(State.STOP_FAILED, old.state)
        old.close()
        val next = turn()
        next.read("另一侧", 30)
        assertEquals(1, requests.size)
        pending.acceptsStop = true
        assertTrue(stopRecoveryVoice())
        old.read("已离开", 60)
        assertNull(RecoveryReading.active)
        next.read("另一侧", 30)
        pending.report(State.IDLE)
        old.close()
        assertSame(next, RecoveryReading.active)
        assertEquals(2, requests.size)
        next.close()
    }
}
