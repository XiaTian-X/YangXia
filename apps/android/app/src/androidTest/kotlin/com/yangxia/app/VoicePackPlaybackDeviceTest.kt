package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.RecordedExplanation
import com.yangxia.app.data.VoiceScriptWindowSpec
import com.yangxia.app.data.VoiceScripts
import com.yangxia.app.player.TimelineEventDto
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/** 仅在隔离包里写入内存静音样本，核真 AudioTrack 与恢复时钟，不做听感判定。 */
@RunWith(AndroidJUnit4::class)
class VoicePackPlaybackDeviceTest {
    @Test fun realAudioTrackUsesRegisteredDurationAndIndependentSentenceBeyond48Seconds() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        check(app.packageName != "com.yangxia.app") { "请在隔离测试包中验证" }
        ActivityScenario.launch(ComponentActivity::class.java).use {
            AndroidAudioEngine(app, enableTts = false).use { engine ->
                for (seconds in listOf(35, 52)) {
                    val boundary = seconds - 2
                    val spec = VoiceScripts.T022_R1.copy(
                        scriptId = "T099-r1", totalSeconds = seconds,
                        windows = listOf(
                            VoiceScriptWindowSpec(0, boundary, 0, independent = true),
                            VoiceScriptWindowSpec(boundary, seconds - 1, 4, independent = true, isReminder = true),
                        ),
                    )
                    val output = engine.prepareRecording(ByteArray(spec.pcmBytes), spec)
                    val start = TimelineEventDto(state = "explain", phaseGroup = "ex-1-explain", narration = "讲解样例")
                    RecordedExplanation("synthetic", start, output, spec) { true }.use { recording ->
                        recording.restorePaused(boundary - 1.0, 10)
                        recording.resume()
                        recording.tick(boundary - 0.05)
                        assertEquals("waiting", recording.state)
                        assertNull(output.playedFrames())
                        recording.tick(boundary + 0.01)
                        assertEquals("playing", recording.state)
                        Thread.sleep(350)
                        assertTrue("已在独立句首播放 $seconds 秒规格的 PCM", checkNotNull(output.playedFrames()) > 0)
                        recording.pause(boundary + 0.36)
                        assertEquals("paused", recording.state)
                        recording.resume()
                        assertEquals("playing", recording.state)
                        recording.leave()
                        assertNull(output.playedFrames())
                    }
                }
            }
        }
    }
}
