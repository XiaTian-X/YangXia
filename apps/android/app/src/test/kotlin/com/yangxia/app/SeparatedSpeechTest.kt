package com.yangxia.app

import com.yangxia.app.audio.OfflineAudioMixer
import com.yangxia.app.audio.OfflinePhrase
import com.yangxia.app.data.matchesCoursePlayback
import com.yangxia.app.day.dayJson
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.player.ServerPrecomputedTimelineProvider
import com.yangxia.app.service.PlayedSets
import com.yangxia.app.service.courseOpening
import com.yangxia.app.service.hasCourseOpening
import com.yangxia.app.service.shouldVibrate
import com.yangxia.app.service.workoutBreathCue
import com.yangxia.app.service.workoutVoiceVolume
import java.io.File
import java.util.zip.GZIPInputStream
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class SeparatedSpeechTest {
    private val regular = File("../../../contracts/fixtures/courses/ok-a18-home-w1-a.json").readText()
    private val training = File("src/androidTest/assets/voice-course.json").readText()
    private fun player() = QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() })

    private fun speech(raw: String, mode: String): String {
        val course = dayJson.parseToJsonElement(raw).jsonObject
        return buildJsonObject {
            course.forEach { (k, v) -> put(k, v) }
            putJsonObject("coaching") {
                course["coaching"]?.jsonObject?.forEach { (k, v) -> put(k, v) }
                put("speech", mode)
            }
        }.toString()
    }

    private val clips by lazy {
        val dir = File("src/main/assets/audio")
        val manifest = dayJson.parseToJsonElement(dir.resolve("audio_manifest.json").readText()).jsonObject
        val bytes = GZIPInputStream(dir.resolve("audio_pcm.gz").inputStream()).use { it.readBytes() }
        manifest.getValue("entries").jsonObject.mapValues { (_, entry) ->
            val e = entry.jsonObject
            OfflineAudioMixer.decodeLittleEndianPcm16(bytes, e.getValue("offsetSamples").jsonPrimitive.int,
                e.getValue("lengthSamples").jsonPrimitive.int)
        }
    }

    @Test fun ordinaryKeepsAllNumbersAndLegacyKeepsItsVoiceAndClock() = runTest {
        player().use { p ->
            val original = p.buildPlayerPlan(regular)
            val fresh = p.buildPlayerPlan(speech(regular, "digits"))
            assertNull(original.speech)
            assertTrue(original.matchesCoursePlayback(original.course, null))
            assertTrue(fresh.matchesCoursePlayback(fresh.course, null))
            assertEquals("digits", fresh.speech)
            assertEquals("digits", fresh.course.coaching?.speech)
            assertEquals(original.timeline.events.map { it.time }, fresh.timeline.events.map { it.time })
            assertEquals(original.timeline.events.map { it.cueType }, fresh.timeline.events.map { it.cueType })
            assertEquals(original.timeline.totalDuration, fresh.timeline.totalDuration, 0.000001)
            assertEquals("1，吸", original.timeline.events.first { it.state == "action" }.voice)
            val opening = fresh.timeline.events.slice(requireNotNull(courseOpening(fresh)))
            assertEquals(listOf("1", null, null, "2", null, null), opening.map { it.voice })
            assertEquals(listOf("inhale", null, "exhale", "inhale", null, "exhale"),
                opening.map { it.breathPluck?.direction })
            val all = fresh.timeline.events.filter { it.state == "action" && it.phaseGroup == opening.first().phaseGroup }
            assertEquals((1..15).map(Int::toString), all.filter { it.isCountJumpBeat }.map { it.voice })
            assertEquals(original.timeline.events.filter { it.state == "rest" }.map { it.voice },
                fresh.timeline.events.filter { it.state == "rest" }.map { it.voice })
            val e = all.last()
            assertTrue(PlayedSets().finish(fresh.timeline.events, e.time).isEmpty())
            assertEquals(1, PlayedSets().finish(fresh.timeline.events, e.time + e.beatDur).size)
            assertFalse(hasCourseOpening(fresh.copy(timeline = fresh.timeline.copy(events = emptyList()))))
        }
    }

    @Test fun quickJsAndFullPrecomputationKeepAllGuidedCountsOnScreen() = runTest {
        val source = speech(training, "separate")
        player().use { p ->
            for (timing in listOf("on-up", "on-rep")) {
                val patch = """{"countTiming":"$timing","breathLead":0}"""
                val local = p.buildPlayerPlan(source, "{}", patch)
                val raw = p.evalRawJson(
                    "globalThis.__yxToJniSafeJson(globalThis.YangXiaPlayer.buildPlayerPlan(" +
                        "JSON.parse(${QuickJsTimelineProvider.lit(source)}),{},$patch))",
                )
                val full = dayJson.decodeFromString(PlayerPlanResultDto.serializer(), raw)
                val cached = ServerPrecomputedTimelineProvider({ full }).buildPlayerPlan(source, "{}", patch)
                for (plan in listOf(local, cached)) {
                    assertTrue("核实 $timing 播报方式", plan.matchesCoursePlayback(plan.course, patch))
                }
                assertEquals("separate", local.speech)
                assertEquals(cached.speech, local.speech)
                assertEquals(cached.timeline.events.map { it.copy(srtText = null) }, local.timeline.events)
                val events = local.timeline.events
                val opening = events.slice(requireNotNull(courseOpening(local)))
                val first = opening.first()
                assertEquals("吸", first.voice)
                assertEquals(listOf("吸", null, "呼", "吸", null, "呼"), opening.map { it.voice })
                assertEquals(listOf(1, 2), opening.mapNotNull { it.screenCount })
                assertEquals(1, opening[if (timing == "on-up") 0 else 2].screenCount)
                assertTrue(events.none { it.voice2 != null })
                assertTrue(events.any { it.screenCount == 12 })
                assertTrue(events.filter { it.state == "action" && !it.isTimedMode }.none {
                    it.voice?.any(Char::isDigit) == true
                })
                val countdown = events.filter { it.isTimedMode && (it.view.secLeft ?: 0) in 1..5 }.take(5)
                assertEquals(listOf("5","4","3","2","1"), countdown.map { it.voice })
                assertEquals(listOf(null, "inhale", null, "exhale", null),
                    countdown.map { it.breathPluck?.direction })
                assertEquals(listOf(null, 15, null, 15, null), countdown.map {
                    workoutBreathCue(local, it, 0, true)?.volume
                })
            }
        }
    }

    @Test fun onlyUnguidedFinalCountsShareAnAudioTrackWithTheEnding() = runTest {
        val plan = player().use {
            it.buildPlayerPlan(speech(regular, "digits"), "{}", """{"countTiming":"on-rep","breathLead":2}""")
        }
        assertTrue(plan.matchesCoursePlayback(plan.course, """{"countTiming":"on-rep","breathLead":2}"""))
        val events = plan.timeline.events
        assertTrue(events.any { it.voice2?.text == "本组完成" && it.voice == "15" })
        for ((i, event) in events.withIndex()) {
            val second = event.voice2 ?: continue
            assertEquals("本组完成", second.text)
            assertNull(event.screenCount)
            assertTrue(requireNotNull(event.voice).toInt() > 2)
            val audio = OfflinePhrase.separated(clips, requireNotNull(event.voiceTokens), second.tokens,
                22050, event.bpm, 60, 92, second.delay, events[i + 1].time - event.time)
            assertNotNull("第 $i 拍 ${event.voice} 和 ${second.text}", audio)
        }
    }

    @Test fun quietestVoicePreservesLegacyProtectionAndExplicitMute() = runTest {
        player().use { p ->
            for (fresh in listOf(false, true)) {
                val plan = p.buildPlayerPlan(if (fresh) speech(training, "separate") else training,
                    """{"breathVolume":15}""")
                val direction = plan.timeline.events.first { it.state == "action" && it.voice == "呼" }
                assertTrue(direction.voiceVolScale > 0 && direction.voiceVolScale < 0.5)
                val low = workoutVoiceVolume(1, direction.voiceVolScale, plan.speech != null)
                assertEquals(if (fresh) 1 else 0, low)
                val protected = plan.copy(floor = "pluck")
                assertEquals(if (fresh) null else 15, workoutBreathCue(protected, direction, 0, low == 0)?.volume)
                assertEquals(0, workoutVoiceVolume(0, direction.voiceVolScale, fresh))
                assertEquals(0, workoutVoiceVolume(1, 0.0, fresh))
                assertEquals(46, workoutVoiceVolume(92, 0.5, fresh))
            }
        }
    }

    @Test fun vibrationStaysOnStartAndOriginalRepBeatsOnly() = runTest {
        player().use { p ->
            for (source in listOf(regular, speech(regular, "digits"), training, speech(training, "separate"))) {
                val events = p.buildPlayerPlan(source).timeline.events
                assertTrue(events.any { it.cueType == "count-go" })
                assertTrue(events.any { it.cueType == "count-321" })
                assertTrue(events.none { it.shouldVibrate(false) })
                assertEquals(events.filter { it.cueType == "count-go" || it.cueType == "rep" ||
                    (it.isSetFinalRep && it.cueType != "none") }, events.filter { it.shouldVibrate(true) })
            }
        }
    }

    @Test fun pairHasDistinctLevelsRealSilenceCompleteTokensAndNoOverlapAtDifferentRates() {
        for (bpm in listOf(60, 110)) {
            val first = listOf("10_short", "2")
            val second = listOf("本组完成")
            val pair = requireNotNull(OfflinePhrase.separated(clips, first, second, 22050, bpm, 46, 92, 1.0, 2.0))
            val count = requireNotNull(OfflinePhrase.prepare(clips, second, 22050, bpm, 92))
            val lead = requireNotNull(OfflinePhrase.prepare(clips, first, 22050, bpm, 46)).pcm
            assertEquals(0.92f, pair.gain, 0.00001f)
            assertEquals(pair.rate + count.pcm.size, pair.pcm.size)
            assertArrayEquals(count.pcm, pair.pcm.copyOfRange(pair.rate, pair.pcm.size))
            assertTrue(lead.indices.all { kotlin.math.abs(pair.pcm[it] * 2 - lead[it]) <= 1 })
            assertTrue((lead.size until pair.rate).all { pair.pcm[it].toInt() == 0 })
            for (missing in listOf("tok:本组完成","tok:10_short","tok:2")) {
                assertNull(OfflinePhrase.separated(clips - missing, first, second, 22050, bpm, 46, 92, 1.0, 2.0))
            }
        }
        assertNull(OfflinePhrase.separated(clips, listOf("吸"), listOf("1"), 22050, 60, 46, 92, 1.0, 2.0))
        for (offset in listOf(Double.NaN, Double.POSITIVE_INFINITY, -1.0, 0.25, 0.51, 4.0)) {
            assertNull(OfflinePhrase.separated(clips, listOf("1"), listOf("本组完成"), 22050, 60,
                60, 92, offset, 1.0))
        }
    }
}
