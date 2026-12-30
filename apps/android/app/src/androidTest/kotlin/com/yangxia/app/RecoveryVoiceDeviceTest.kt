package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.serialization.json.jsonObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 只测组件和焦点、生命周期交接。合成输出记录请求，不改系统音量、不访问档案或网络。 */
@RunWith(AndroidJUnit4::class)
class RecoveryVoiceDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val index = mutableStateOf(4)
    private val alternative = mutableStateOf(false)
    private val finished = mutableStateOf(false)
    private val running = mutableStateOf(false)
    private val stopped = mutableStateOf(false)
    private val foreground = mutableStateOf(true)
    private val valid = mutableStateOf(true)
    private val device = mutableStateOf<DevicePrefs?>(DevicePrefs(voiceVol = 37))
    private val calls = mutableListOf<String>()
    private var stops = 0
    private lateinit var report: (State) -> Unit

    private fun launch() {
        val raw = InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json")
            .bufferedReader().use { dayJson.parseToJsonElement(it.readText()) }
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue("18-39岁-居家版")
        val positions = dayJson.decodeFromJsonElement(Readiness.serializer(), raw).stretches.getValue("rest").ordered()
        rule.setContent {
            YangXiaTheme {
                if (!alternative.value) RecoveryVoice(positions[index.value], finished.value, running.value, stopped.value,
                    foreground.value, valid.value, device.value) { callback ->
                    report = callback
                    object : RecoveryReadout {
                        override fun start(text: String, volume: Int) {
                            assertEquals(37, volume)
                            calls += text
                        }
                        override fun stop(): Boolean { stops++; return true }
                    }
                }
            }
        }
        rule.waitUntil(5000) { rule.activity.hasWindowFocus() }
    }

    @After fun stop() {
        rule.runOnIdle { stopRecoveryVoice() }
    }

    @Test fun readingIsOptionalReversibleAndCannotAdvanceThePosition() {
        launch()
        val item = rule.onNodeWithTag("recovery-voice-item")
        val back = rule.onNodeWithTag("recovery-voice-return")
        assertTrue(calls.isEmpty())
        item.performClick()
        rule.onNodeWithTag("recovery-voice-stop").assertExists()
        val late = rule.runOnIdle {
            assertTrue(calls.single().contains("右脚踝搭在左膝"))
            report(State.PLAYING)
            report
        }
        rule.runOnIdle { index.value = 5 }
        item.performClick()
        rule.runOnIdle {
            assertEquals(1, stops)
            assertTrue(calls.last().contains("左脚踝搭在右膝"))
            late(State.IDLE)
        }
        rule.onNodeWithTag("recovery-voice-stop").performClick()
        rule.runOnIdle { finished.value = true }
        item.assertDoesNotExist()
        back.performClick()
        rule.runOnIdle {
            assertTrue(calls.last().startsWith("吸气，松开"))
            report(State.IDLE)
        }
        back.assertExists()
        assertEquals(5, index.value)
        assertEquals(3, calls.size)
        assertEquals(2, stops)
    }

    @Test fun mutedOfflineUnavailableAndInterruptedKeepTheOriginalPage() {
        device.value = DevicePrefs(voiceVol = 0)
        launch()
        val item = rule.onNodeWithTag("recovery-voice-item")
        val hint = rule.onNodeWithTag("recovery-voice-hint")
        item.assertDoesNotExist()
        hint.assertTextContains("静音", substring = true)
        rule.runOnIdle { device.value = DevicePrefs(forceOfflineVoice = true) }
        hint.assertTextContains("内置", substring = true)
        rule.runOnIdle { device.value = DevicePrefs(voiceVol = 37) }
        item.performClick()
        rule.runOnIdle { report(State.NO_VOICE) }
        hint.assertTextContains("离线中文", substring = true)
        item.assertDoesNotExist()
        rule.runOnIdle { index.value = 6 }
        item.performClick()
        rule.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
        rule.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        rule.waitUntil(5000) { rule.activity.hasWindowFocus() }
        item.assertExists()
        assertEquals(1, stops)
        assertEquals(2, calls.size)
        for (flag in listOf(running, foreground, valid, stopped, alternative)) {
            item.performClick()
            rule.runOnIdle { flag.value = !flag.value }
            rule.onNodeWithTag("recovery-voice").assertDoesNotExist()
            rule.runOnIdle { report(State.PLAYING); flag.value = !flag.value }
            item.assertExists()
        }
        assertEquals(6, stops)
        assertEquals(7, calls.size)
    }
}
