package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.network.HttpTrustState
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.storage.DevicePrefsStore
import com.yangxia.app.ui.screens.SettingsScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 仅在独立测试包检查偏好与界面。没有账户或档案，试听只检查选中的音色，不自动发声。 */
@RunWith(AndroidJUnit4::class)
class DualShortVoiceSettingsDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Before fun requireIsolatedPackage() {
        assumeTrue("须使用独立测试包", context.packageName != "com.yangxia.app")
    }

    @Test fun voiceSurvivesPreferenceReloadAndUnrelatedEdits() = runBlocking {
        val store = DevicePrefsStore(context)
        val before = store.prefsFlow.first()
        try {
            store.update { it.copy(shortTimbre = "male") }
            store.update { it.copy(vibrate = !it.vibrate) }
            assertEquals(before.copy(shortTimbre = "male", vibrate = !before.vibrate),
                DevicePrefsStore(context).prefsFlow.first())
            store.update { it.copy(shortTimbre = "invalid") }
            assertEquals("female", store.prefsFlow.first().shortTimbre)
        } finally {
            store.update { before }
        }
    }

    @Test fun switchingStopsOldPreviewAndKeepsLectureAndVolume() {
        // 普通单包构建不等待不可用的控件。双包联验可显式声明预期。
        val expected = InstrumentationRegistry.getArguments().getString("expectDualShortVoices") == "true"
        val assets = context.assets.list("audio").orEmpty()
        assumeTrue(expected || ("male" in assets && "female" in assets))
        val initial = DevicePrefs(voiceVol = 32, forceOfflineVoice = false)
        val prefs = mutableStateOf(initial)
        val events = mutableListOf<String>()
        rule.setContent {
            YangXiaTheme {
                Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                    SettingsScreen(
                        serverUrl = "https://example.invalid", trust = HttpTrustState(null),
                        onReviewHttp = {}, profileCode = null, playbackEditor = null, sampleError = null,
                        pendingSessionCount = 0, allowTailscale = false, devicePrefs = prefs.value,
                        busy = false, message = null, error = null, onBack = {}, onToggleTailscale = {},
                        onUpdateDevicePrefs = { prefs.value = it(prefs.value); events.add(prefs.value.shortTimbre) },
                        onStopSample = { events.add("stop") },
                        onTestOfflineVoice = { events.add("sample-" + prefs.value.shortTimbre) },
                        onOpenReminders = {}, onLogout = {},
                    )
                }
            }
        }
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("short-timbre-male").fetchSemanticsNodes().isNotEmpty() }
        val male = rule.onNodeWithTag("short-timbre-male")
        val female = rule.onNodeWithTag("short-timbre-female")
        val sample = rule.onNodeWithTag("sample-voice")
        female.performScrollTo().assertIsSelected()
        male.performScrollTo().performClick()
        male.assertIsSelected()
        sample.performScrollTo().assertTextContains("男声", substring = true).performClick()
        rule.onNodeWithTag("builtin-only-switch").assertIsOff()
        rule.runOnIdle { assertEquals(initial.copy(shortTimbre = "male"), prefs.value) }
        female.performScrollTo().performClick()
        sample.performScrollTo().assertTextContains("女声", substring = true).performClick()
        rule.runOnIdle {
            assertEquals(listOf("stop", "male", "sample-male", "stop", "female", "sample-female"), events)
            assertEquals(initial, prefs.value)
            prefs.value = initial.copy(voiceVol = 0)
        }
        sample.assertIsNotEnabled()
    }
}
