package com.yangxia.app

import android.media.ToneGenerator
import com.yangxia.app.day.*
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.*
import java.io.File
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

/** 以原成品的保持与换气字段驱动，音频输出只记事件，测试不连接设备。 */
class StretchGuideSoundTest {
    private val product = "18-39岁-居家版"
    private val spec = File("../../../contracts/fixtures/data/rules.json").readText().let {
        val raw = dayJson.parseToJsonElement(it).jsonObject.getValue("readiness").jsonObject
            .getValue("byProduct").jsonObject.getValue(product)
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).copy(version = 1, week = 2)
    }
    private val rest = spec.stretches.getValue("rest")
    private val legs = spec.stretches.getValue("A")

    @Test fun chaptersDescribeExactlyTheOriginalPositionsInAllFourWeeks() {
        for (week in 1..4) {
            val current = spec.copy(week = week)
            val chapters = stretchChapters(product, current, rest, "rest")
            assertEquals(listOf(
                StretchChapter("下肢灵活性", 0, 10, 300),
                StretchChapter("背部与手臂", 10, 6, 180),
                StretchChapter("放松整理", 16, 1, 240),
            ), chapters)
            val post = stretchChapters(product, current, legs, "A")
            assertEquals(listOf(StretchChapter("腿臀拉伸", 0, 10, 200), StretchChapter("收尾深呼吸", 10, 1, 50)), post)
            for ((seq, groups) in listOf(rest to chapters, legs to post)) {
                val positions = seq.ordered()
                for (i in positions.indices) assertEquals(1, groups.count { i in it })
                for (c in groups) assertEquals(c.seconds, positions.filterIndexed { i, _ -> i in c }.sumOf { it.step.seconds!! })
                assertFalse(groups.any { -1 in it || positions.size in it })
            }
        }
        assertEquals("婴儿式", rest.ordered()[15].title)
        assertEquals("猫牛式和婴儿式", rest.ordered()[16].title)
        assertTrue(rest.steps.last().text.contains("自行换项"))
        assertFalse(rest.steps.any { it.inhaleSeconds != 0 || it.exhaleSeconds != 0 })
        assertEquals(listOf(1,2,1,2,1,2,1,2,1,2,0,1,2,1,2,0,0), rest.ordered().map { it.side })
    }

    @Test fun noChaptersForOldUnknownMismatchedOrModifiedOriginals() {
        for (key in listOf("A", "rest")) {
            val source = spec.stretches.getValue(key)
            for (v in listOf(null, 0, 5)) assertTrue(stretchChapters(product, spec.copy(week = v), source, key).isEmpty())
            for (other in listOf(null, "", "18-39岁-居家版（稳定期）", "18-39岁-纯徒手版", "40-64岁-居家版"))
                assertTrue(stretchChapters(other, spec, source, key).isEmpty())
            for (wrong in listOf(spec.copy(version = 0), spec.copy(venue = "bw"), spec.copy(age = "a40"),
                spec.copy(stretches = emptyMap()))) assertTrue(stretchChapters(product, wrong, source, key).isEmpty())
            for (x in listOf(source.copy(steps = source.steps.reversed()), source.copy(notes = source.notes.dropLast(1)),
                source.copy(source = ""), source.copy(steps = source.steps.dropLast(1)),
                source.copy(steps = source.steps.map { it.copy(perSide = false) }),
                source.copy(steps = source.steps.map { it.copy(sideLabel = null) }),
                source.copy(steps = source.steps.map { it.copy(seconds = 1) }),
                source.copy(steps = source.steps.map { it.copy(breathing = "") }),
                source.copy(steps = source.steps.map { it.copy(inhaleSeconds = 7) }))) {
                assertTrue(stretchChapters(product, spec.copy(stretches = mapOf(key to x)), x, key).isEmpty())
            }
        }
        assertTrue(stretchChapters(product, spec, rest, "A").isEmpty())
        assertTrue(stretchChapters(product, spec, legs, "rest").isEmpty())
        for ((key, other) in spec.stretches.filterKeys { it !in setOf("A", "rest") })
            assertTrue(stretchChapters(product, spec, other, key).isEmpty())
        for ((key, warmup) in spec.warmups)
            assertTrue(stretchChapters(product, spec, warmup, key).isEmpty())
    }

    @Test fun originalRiseNoteIsConditionalAndOnlyOnRelevantChapterPositions() {
        assertEquals("有高血压（包括吃药控制住的）时，做完趴着、躺着的动作，先侧身坐起来，停两三口气再站起来。", STRETCH_RISE_NOTE)
        assertFalse(STRETCH_RISE_NOTE.contains("秒"))
        fun indices(seq: StretchSequence, chaptered: Boolean) = seq.ordered().mapIndexedNotNull { i, p ->
            i.takeIf { showStretchRiseNote(chaptered, i, p) }
        }
        assertEquals(listOf(0, 4, 5, 7, 15, 16), indices(rest, true))
        assertEquals(listOf(0, 4, 5, 7, 10), indices(legs, true))
        for (seq in listOf(rest, legs)) assertTrue(indices(seq, false).isEmpty())
    }

    @Test fun endOfClockIsNotEndOfActivity() {
        val positions = rest.ordered()
        for ((i, p) in positions.withIndex()) {
            val hint = stretchReturnHint(p, i == positions.lastIndex, true)
            assertEquals(p.side == 1, "换另" in hint)
            assertEquals(i == 16, "回到原时段" in hint)
            assertFalse("已完成" in hint || "已保存" in hint)
        }
        assertTrue("整理" in stretchReturnHint(legs.ordered().last(), true, false))
    }

    private data class Signal(val volume: Int, val type: Int, val duration: Int)
    private class Probe {
        val signals = mutableListOf<Signal>()
        var stops = 0
        var releases = 0
        var created = 0
        var rejects = false
        fun output(volume: Int): StretchOutput {
            created++
            return object : StretchOutput {
                override fun play(tone: Int, milliseconds: Int): Boolean {
                    signals += Signal(volume, tone, milliseconds)
                    return !rejects
                }
                override fun stop() { stops++ }
                override fun release() { releases++ }
            }
        }
    }

    private fun probeGuide(seq: StretchSequence, volume: StretchVolumes): Probe {
        val probe = Probe()
        for (position in seq.ordered()) {
            val s = StretchGuideSound(volume, probe::output)
            val turn = s.begin()!!
            val step = position.step
            val duration = checkNotNull(step.seconds)
            repeat(duration) { assertTrue(s.tick(turn, step.phase(it), false)) }
            repeat(2) { assertTrue(s.tick(turn, step.phase(duration), true)) }
            s.close()
        }
        return probe
    }

    @Test fun onlyEndMarkersForSeventeenPositionsEvenAtBreathFloor() {
        val device = DevicePrefs(voiceVol = 0, cueVol = 38, breathVol = 0)
        val probe = probeGuide(rest, StretchVolumes.select(true, device, true))
        assertEquals(List(17) { Signal(38, ToneGenerator.TONE_PROP_ACK, 450) }, probe.signals)
        assertEquals(17, probe.releases)
        val muted = probeGuide(rest, StretchVolumes.select(true, device.copy(cueVol = 0), true))
        assertEquals(0, muted.created)
    }

    @Test fun onlyOriginalPostureBreathsHaveDirectionalSignals() {
        val p = DevicePrefs(voiceVol = 0, cueVol = 19, breathVol = 34)
        val audible = probeGuide(legs, StretchVolumes.select(true, p, false))
        val ack = Signal(19, ToneGenerator.TONE_PROP_ACK, 450)
        val pair = listOf(Signal(34, ToneGenerator.TONE_PROP_BEEP, 140), Signal(34, ToneGenerator.TONE_PROP_BEEP2, 270))
        assertEquals(List(10) { ack } + List(5) { pair }.flatten() + ack, audible.signals)
        val mute = p.copy(voiceVol = 100, cueVol = 0, breathVol = 0)
        assertEquals(0, probeGuide(legs, StretchVolumes.select(true, mute, false)).created)
        assertEquals(List(5) { pair }.flatten().map { it.copy(volume = 15) },
            probeGuide(legs, StretchVolumes.select(true, mute, true)).signals)
        assertEquals(List(11) { ack }, probeGuide(legs, StretchVolumes.select(true, p.copy(breathVol = 0), false)).signals)
        assertEquals(StretchVolumes(65, 65, original = true), StretchVolumes.select(false, mute, false))
        assertEquals(StretchVolumes(100, 0), StretchVolumes.select(true, p.copy(cueVol = 110, breathVol = -1), false))
    }

    @Test fun pauseAndCloseStopTheCurrentSignalAndRejectLateChecks() {
        val probe = Probe()
        val s = StretchGuideSound(StretchVolumes(66, 50), probe::output)
        val first = s.begin()!!
        s.tick(first, "吸气", false)
        s.pause()
        assertEquals(1, probe.stops)
        s.tick(first, "呼气", false)
        val second = s.begin()!!
        s.tick(first, "", true)
        s.tick(second, "吸气", false)
        assertEquals(1, probe.signals.size)
        s.tick(second, "呼气", false)
        s.close()
        s.close()
        s.tick(second, "", true)
        assertNull(s.begin())
        assertEquals(2, probe.stops)
        assertEquals(1, probe.releases)
        assertEquals(listOf(ToneGenerator.TONE_PROP_BEEP, ToneGenerator.TONE_PROP_BEEP2), probe.signals.map { it.type })
    }

    @Test fun delayedDayCheckUsesOnlyTheCurrentBreathOrTheEnd() = runBlocking {
        val step = legs.steps.last()
        for ((after, signal) in listOf(
            3999L to ToneGenerator.TONE_PROP_BEEP, 4000L to ToneGenerator.TONE_PROP_BEEP2,
            49999L to ToneGenerator.TONE_PROP_BEEP2, 50000L to ToneGenerator.TONE_PROP_ACK,
            51000L to ToneGenerator.TONE_PROP_ACK,
        )) {
            val output = Probe()
            val sound = StretchGuideSound(StretchVolumes(40, 40), output::output)
            val turn = sound.begin()!!
            var time = 3900L
            val at = checkNotNull(stretchMoment(step, 0, 2000, true, { time }) { time = after; true })
            assertEquals(minOf(after, 50000L), at.elapsed)
            assertEquals(after >= 50000L, at.end)
            if (at.end) assertEquals("", at.phase)
            sound.tick(turn, at.phase, at.end)
            assertEquals(listOf(signal), output.signals.map { it.type })
            sound.close()
        }
        assertNull(stretchMoment(step, 0, 49999, true, { 50000L }) { false })
    }

    @Test fun unavailableToneDoesNotRetryOnEveryTick() {
        val probe = Probe().also { it.rejects = true }
        val s = StretchGuideSound(StretchVolumes(60, 40), probe::output)
        val turn = s.begin()!!
        assertFalse(s.tick(turn, "呼气", false))
        repeat(6) { assertTrue(s.tick(turn, "呼气", false)) }
        assertEquals(1, probe.signals.size)
        s.close()
        val absent = StretchGuideSound(StretchVolumes(60, 40)) { error("no audio") }
        assertFalse(absent.tick(absent.begin()!!, "", true))
        absent.close()
    }
}
