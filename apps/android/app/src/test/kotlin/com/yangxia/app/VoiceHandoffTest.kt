package com.yangxia.app

import com.yangxia.app.audio.LessonReader
import com.yangxia.app.audio.OfflineAudioMixer
import com.yangxia.app.audio.OfflinePhrase
import com.yangxia.app.data.VoiceSetting
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.data.hasRecordedWindow
import com.yangxia.app.day.dayJson
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.ExplainMath
import com.yangxia.app.player.PartDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.service.LessonIntro
import com.yangxia.app.service.WorkoutBreathCue
import com.yangxia.app.service.workoutBreathCue
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.automaticLesson
import com.yangxia.app.ui.screens.hasCompleteLesson
import com.yangxia.app.ui.screens.lessonHint
import com.yangxia.app.ui.screens.recordingHint
import java.io.File
import java.util.zip.GZIPInputStream
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class VoiceHandoffTest {
    // 直接读随包词元。验证缺少中文引擎时整句有声源，不把排队成功当成真机听感。
    @Test fun offlinePackContainsWholePhrasesAndKeepsFirstBreathAfterLesson() = runTest {
        val audio = File("src/main/assets/audio")
        val manifest = Json.parseToJsonElement(audio.resolve("audio_manifest.json").readText()).jsonObject
        val hz = manifest.getValue("sampleRate").jsonPrimitive.int
        val pcm = GZIPInputStream(audio.resolve("audio_pcm.gz").inputStream()).use { it.readBytes() }
        val clips = manifest.getValue("entries").jsonObject.mapValues { (_, v) ->
            val entry = v.jsonObject
            OfflineAudioMixer.decodeLittleEndianPcm16(pcm, entry.getValue("offsetSamples").jsonPrimitive.int,
                entry.getValue("lengthSamples").jsonPrimitive.int)
        }
        val raw = File("src/androidTest/assets/voice-course.json").readText()
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { player ->
            for (timing in listOf("on-up", "on-rep")) {
                val plan = player.buildPlayerPlan(raw, "{}", """{"countTiming":"$timing","breathLead":0,"breathAfter":"quiet"}""")
                val course = plan.course
                assertTrue(course.hasRecordedWindow())
                assertEquals(timing, plan.effectiveSettings.countTiming)
                val events = plan.timeline.events
                val first = events.first()
                val intro = LessonIntro(first, restored = false)
                val lesson = checkNotNull(course.automaticLesson())
                assertTrue(intro.consume(first, lesson.hasCompleteLesson()))
                assertFalse(intro.consume(first, true))
                assertEquals(listOf("吸"), first.voiceTokens)
                val heads = events.filter { it.state == "breathing" && it.isCountJumpBeat }
                assertEquals(2 * lesson.count, heads.size)
                heads.forEachIndexed { i, e ->
                    val dir = if (i % 2 == 0) "inhale" else "exhale"
                    assertNull(workoutBreathCue(plan, e, 0, false))
                    assertEquals(WorkoutBreathCue(dir, false, 15), workoutBreathCue(plan, e, 0, true))
                    assertTrue(clips.getValue("breath_action_$dir").any { it != 0.toShort() })
                }
                val lines = events.filter { !it.voice.isNullOrBlank() }
                assertTrue(lines.any { it.voice == if (timing == "on-up") "1，吸" else "1，呼" })
                for (e in lines.distinctBy { it.voice }) {
                    val tokens = checkNotNull(e.voiceTokens)
                    val phrase = OfflinePhrase.prepare(clips, tokens, hz, e.bpm, plan.effectiveSettings.voiceVolume)
                    assertNotNull("离线词元不完整：${e.voice}", phrase)
                }
            }
        }
    }

    @Test fun recordingWindowChecksEachConditionAgainstTheEligibleFirstWeek() {
        val raw = File("src/androidTest/assets/voice-course.json").readText()
        val course = dayJson.decodeFromString<CourseDto>(raw)
        val source = course.source
        val coaching = checkNotNull(course.coaching)
        val lesson = checkNotNull(course.automaticLesson())
        assertTrue(course.hasRecordedWindow())

        // 每次只改合格首周课的一项。保留教学原文不代表仍有录音窗口。
        for ((reason, other) in listOf(
            "首周拆课" to course.copy(coaching = coaching.copy(part = PartDto(1, 2))),
            "保留教学" to course.copy(source = source.copy(week = 2)),
            "旧模板" to course.copy(source = source.copy(templates = "v0")),
            "当天调整" to course.copy(source = source.copy(variant = "grip")),
            "减量" to course.copy(source = source.copy(type = "减量")),
            "稳定期" to course.copy(source = source.copy(phase = "稳定")),
            "讲解字速" to course.copy(coaching = coaching.copy(
                explain = checkNotNull(coaching.explain).copy(charsPerSecond = 5.0))),
        )) {
            assertFalse(reason, other.hasRecordedWindow())
            assertEquals(reason, lesson, other.automaticLesson())
        }
        val ordinary = course.copy(coaching = coaching.copy(training = false))
        assertFalse(ordinary.hasRecordedWindow())
        assertNull(ordinary.automaticLesson())
        // 新起始段重新培训时可以再次匹配原文。可否播放仍须另核本次授权和批次。
        assertTrue(course.copy(source = source.copy(segment = 2)).hasRecordedWindow())
    }

    @Test fun recordingReadinessCannotStandInForTheCurrentCourseOrSpokenText() {
        val ready = VoiceSetting("sample", "local", VoiceStatus.READY, setOf("old"))
        assertTrue(recordingHint(ready, DevicePrefs(), "new").contains("没有对应"))
        for (status in listOf(VoiceStatus.RETRY, VoiceStatus.EXPIRED, VoiceStatus.DEFERRED)) {
            val text = recordingHint(ready.copy(status = status), DevicePrefs(), "new")
            assertTrue(text.contains("刷新"))
            assertFalse(text.contains("自动播放"))
        }
        assertFalse(recordingHint(ready.copy(status = VoiceStatus.OFF), DevicePrefs(), "old").contains("刷新"))
        assertTrue(checkNotNull(lessonHint(92, false, LessonReader.State.NO_VOICE)).contains("看文字"))
        for (state in listOf("muted", "builtin", "systemText")) {
            val status = ExplainMath.voice(state, 0.0, 50, paused = false, narrationOn = false, narrating = false)
            assertFalse(status.speaking)
            assertTrue(status.text.contains("文字"))
            assertNull(status.window)
        }
    }
}
