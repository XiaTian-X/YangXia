package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.RecordedExplanation
import com.yangxia.app.player.TimelineEventDto
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/** 合成波形只进内存。禁用测试引擎的系统朗读，无须安装或更换手机发音人。 */
@RunWith(AndroidJUnit4::class)
class RecordedVoiceDeviceTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun recordedPcmWithNoTtsPausesRestartsAtSafeBoundaryAndStopsBeforeTheNextStage() {
        check(app.packageName != "com.yangxia.app") { "请在隔离测试包中验证" }
        ActivityScenario.launch(ComponentActivity::class.java).use {
            AndroidAudioEngine(app, enableTts = false).use { engine ->
                assertFalse(engine.ttsChineseAvailable)
                val first = TimelineEventDto(state = "explain", phaseGroup = "ex-0-explain", narration = "讲解样例")
                val wave = syntheticVoice()
                val output = engine.prepareRecording(wave.copyOfRange(62, wave.size))
                RecordedExplanation("device", first, output) { true }.use { voice ->
                    assertTrue(voice.start(first, 0.0, 30))
                    Thread.sleep(350)
                    assertTrue("真机已播出 PCM 帧", checkNotNull(output.playedFrames()) > 0)
                    voice.pause(0.35)
                    assertEquals("paused", voice.state)
                    assertNull(output.playedFrames())
                    voice.resume()
                    assertEquals("playing", voice.state)
                    voice.leave()
                    assertNull(output.playedFrames())
                    voice.restorePaused(41.0, 30)
                    voice.resume()
                    voice.tick(42.98)
                    assertEquals("waiting", voice.state)
                    assertNull(output.playedFrames())
                    voice.tick(43.01)
                    assertEquals("playing", voice.state)
                    val start = android.os.SystemClock.elapsedRealtime()
                    do {
                        Thread.sleep(40)
                        val delta = (android.os.SystemClock.elapsedRealtime() - start) / 1000.0
                        voice.tick(43.01 + delta)
                    } while (voice.state == "playing" && delta < 6.95)
                    assertEquals("finished", voice.state)
                    assertNull(output.playedFrames())
                    assertFalse(engine.narrating)
                }
            }
        }
    }
}
