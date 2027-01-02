package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.data.activateShortContentScope
import com.yangxia.app.day.dayJson
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.courseOpening
import com.yangxia.app.service.playCourseOpening
import kotlinx.coroutines.*
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/** 使用隔离包的合成课，窗口和音量走真实播放器。无个人登录、开练或保存动作。 */
@RunWith(AndroidJUnit4::class)
class SeparatedSpeechDeviceTest {
    @Test fun openingUsesOneCancellableTrackAndKeepsAllCountdownNumbers() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val app = instrumentation.targetContext
        check(app.packageName != "com.yangxia.app" && !WorkoutPlaybackBus.isActiveWorkout())
        activateShortContentScope(app, null)
        val base = dayJson.parseToJsonElement(instrumentation.context.assets
            .open("voice-course.json").bufferedReader().use { it.readText() }).jsonObject
        val course = buildJsonObject {
            base.forEach { (key, v) -> put(key, v) }
            putJsonObject("coaching") {
                base.getValue("coaching").jsonObject.forEach { (key, v) -> put(key, v) }
                put("speech", "separate")
            }
        }.toString()
        ActivityScenario.launch(ComponentActivity::class.java).use {
            val runtime = app.assets.open("player-runtime.js").bufferedReader().use { it.readText() }
            QuickJsTimelineProvider({ runtime }).use { provider ->
                runBlocking {
                    val plan = provider.buildPlayerPlan(course)
                    val events = plan.timeline.events
                    val first = events[requireNotNull(courseOpening(plan)).first]
                    assertEquals("吸", first.voice)
                    assertEquals(1, first.screenCount)
                    assertNull(first.voice2)
                    assertTrue(events.filter { it.screenCount != null }.all {
                        it.voice2 == null && it.voice?.any(Char::isDigit) != true
                    })
                    val end = events.filter { it.isTimedMode && (it.view.secLeft ?: 0) in 1..5 }.take(5)
                    assertEquals(listOf("5","4","3","2","1"), end.map { it.voice })
                    assertEquals(listOf(null,"inhale",null,"exhale",null), end.map { it.breathPluck?.direction })
                    withContext(Dispatchers.Main) {
                        AndroidAudioEngine(app, enableTts = false).use { engine ->
                            val settings = plan.effectiveSettings
                            // “吸”约 302 ms。中途取消或正常播放，下一拍都不应再念数字。
                            val opening = launch { playCourseOpening(engine, plan, settings) }
                            withTimeout(2_000) {
                                while ((engine.shortVoiceFrames() ?: 0) < 1_000) delay(12)
                            }
                            assertTrue(requireNotNull(engine.shortVoiceFrames()) < 9_000)
                            opening.cancelAndJoin()
                            assertNull(engine.shortVoiceFrames())
                            delay(1_050)
                            assertNull(engine.shortVoiceFrames())
                            val full = async { playCourseOpening(engine, plan, settings) }
                            withTimeout(2_000) {
                                while ((engine.shortVoiceFrames() ?: 0) < 1_000) delay(12)
                            }
                            delay(1_050)
                            assertNull(engine.shortVoiceFrames())
                            assertTrue(full.await())
                            assertNull(engine.shortVoiceFrames())
                            assertFalse(playCourseOpening(engine, plan, settings.copy(voiceVolume = 0)))
                            assertNull(engine.shortVoiceFrames())
                        }
                    }
                }
            }
        }
    }
}
