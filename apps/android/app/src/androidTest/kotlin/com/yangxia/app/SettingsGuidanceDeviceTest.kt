package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.data.PlaybackPreferences
import com.yangxia.app.data.PlaybackSnapshot
import com.yangxia.app.data.SavedPlayback
import com.yangxia.app.data.VoiceSetting
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.HttpTrustState
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.PlaybackEditor
import com.yangxia.app.ui.screens.ReminderDialog
import com.yangxia.app.ui.screens.SettingsScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 使用内存中的设置、录音状态和回执，不写设备偏好，不触发权限请求。 */
@RunWith(AndroidJUnit4::class)
class SettingsGuidanceDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val prefs = mutableStateOf(DevicePrefs(voiceVol = 0, forceOfflineVoice = true))
    private val status = mutableStateOf(VoiceStatus.NO_SPACE)

    private fun settings(editor: PlaybackEditor? = null, short: Boolean = false) {
        rule.setContent {
            YangXiaTheme {
                Box((if (short) Modifier.height(340.dp) else Modifier.fillMaxSize()).safeDrawingPadding()) {
                    SettingsScreen(
                        serverUrl = "https://example.invalid", trust = HttpTrustState(null),
                        onReviewHttp = {}, profileCode = "合成档案", playbackEditor = editor,
                        sampleError = null, pendingSessionCount = 0, allowTailscale = false,
                        devicePrefs = prefs.value, busy = false, message = null, error = null,
                        onBack = {}, onToggleTailscale = {}, onUpdateDevicePrefs = { prefs.value = it(prefs.value) },
                        onStopSample = {}, onTestOfflineVoice = {}, onOpenReminders = {}, onLogout = {},
                        voiceSetting = VoiceSetting("fixture", "scope", status.value),
                    )
                }
            }
        }
    }

    @Test fun withdrawalDecisionSeparatesRetryFromDiscardAndCanBeCancelled() {
        val count = mutableStateOf<Int?>(2)
        var confirmed = 0
        rule.setContent {
            YangXiaTheme {
                SettingsScreen(serverUrl = "https://example.invalid", trust = HttpTrustState(null),
                    onReviewHttp = {}, profileCode = "合成档案", playbackEditor = null, sampleError = null,
                    pendingSessionCount = 2, allowTailscale = false, devicePrefs = prefs.value, busy = false,
                    message = null, error = null, onBack = {}, onToggleTailscale = {}, onUpdateDevicePrefs = {},
                    onStopSample = {}, onTestOfflineVoice = {}, onOpenReminders = {}, onLogout = {},
                    withdrawLeft = count.value, onWithdrawCancel = { count.value = null },
                    onWithdrawForce = { confirmed++; count.value = null })
            }
        }
        rule.onNodeWithText("还有 2 条记录传不上去", substring = true).assertExists()
        rule.onNodeWithText("再次尝试同步", substring = true).assertExists()
        rule.onNodeWithText("先不撤回").performClick()
        rule.onNodeWithText("不要了，照样撤回").assertDoesNotExist()
        assertEquals(0, confirmed)
        rule.runOnIdle { count.value = 1 }
        rule.onNodeWithText("还有 1 条记录传不上去", substring = true).assertExists()
        rule.onNodeWithText("不要了，照样撤回").performClick()
        rule.waitForIdle()
        assertEquals(1, confirmed)
    }

    @Test fun recordingGuidanceRemainsVisibleAndAdvancedSwitchKeepsItsValue() {
        settings()
        val mute = hasText("语音已静音", substring = true)
        val refresh = hasText("「今天」点「刷新」", substring = true)
        val builtIn = hasText("关闭「只用内置短口令」", substring = true)
        rule.onNode(mute and refresh and builtIn and hasText("腾出空间", substring = true))
            .performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("builtin-only-switch").performScrollTo().assertIsOn().performClick()
        rule.onNode(builtIn).assertDoesNotExist()
        rule.runOnIdle { status.value = VoiceStatus.EXPIRED }
        rule.onNode(mute and refresh and hasText("联网更新", substring = true)).performScrollTo().assertIsDisplayed()
        rule.runOnIdle { status.value = VoiceStatus.NO_MATCH }
        rule.onNode(mute and hasText("没有对应的自录讲解", substring = true)).performScrollTo().assertIsDisplayed()
        val advanced = rule.onNodeWithTag("precomputed-switch")
        advanced.assertDoesNotExist()
        rule.onNodeWithText("进阶设置").performScrollTo().performClick()
        advanced.performScrollTo().assertIsOff().performClick()
        rule.onNodeWithText("收起进阶设置").performScrollTo().performClick()
        advanced.assertDoesNotExist()
        rule.onNodeWithText("进阶设置").performScrollTo().performClick()
        advanced.performScrollTo().assertIsOn()
        rule.onNodeWithText("「今天」页首点「刷新」", substring = true).performScrollTo().assertIsDisplayed()
    }

    @Test fun savedPreferenceAndRetryDoNotSubmitTwiceAfterProxyError() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        var writes = 0
        var snapshot = PlaybackSnapshot("fixture", "grant", 1, PlaybackPreferences(timing = "on-up"))
        val editor = PlaybackEditor("fixture", scope, { true }, { snapshot }, { base, patch ->
            writes++
            snapshot = base.copy(version = 2, values = base.values.applying(patch))
            SavedPlayback(snapshot)
        }, { throw ApiHttpException(403, "PROXY", "") }, { error("unexpected upgrade") })
        try {
            rule.runOnIdle { editor.reload() }
            settings(editor, short = true)
            rule.onNodeWithText("每次做完时").performScrollTo().performClick()
            rule.onNodeWithTag("sync-playback").performScrollTo().performClick()
            rule.onNode(hasText("已保存", substring = true) and hasText("课程暂未刷新", substring = true))
                .assertIsDisplayed()
            rule.onNodeWithTag("sync-playback").assertDoesNotExist()
            rule.onNodeWithText("重新核对档案设置").performScrollTo().performClick()
            rule.onNodeWithText("每次做完时").performScrollTo().assertIsSelected()
            rule.onNodeWithTag("sync-playback").assertIsNotEnabled()
            rule.runOnIdle { assertEquals(1, writes) }
        } finally { scope.cancel() }
    }

    @Test fun changeFromTwoToFiveWithoutSubmittingAnIntermediateChoice() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val original = PlaybackPreferences(JsonPrimitive(2), "pluck", "on-up")
        val writes = mutableListOf<PlaybackPreferences>()
        val editor = PlaybackEditor("fixture", scope, { true },
            { PlaybackSnapshot("fixture", "grant", 1, original) }, { base, patch ->
                writes.add(patch)
                SavedPlayback(base.copy(version = 2, values = base.values.applying(patch)))
            }, {}, { error("unexpected upgrade") })
        try {
            rule.runOnIdle { editor.reload() }
            settings(editor)
            rule.onNodeWithText("当前选择 · 前 2 次").performScrollTo().assertIsDisplayed()
            rule.onNodeWithText("更改次数").performScrollTo().performClick()
            rule.onNodeWithText("前 5 次").performScrollTo().performClick()
            rule.onNodeWithText("当前选择 · 前 5 次").performScrollTo().assertIsDisplayed()
            rule.runOnIdle { assertEquals(0, writes.size) }
            rule.onNodeWithTag("sync-playback").performScrollTo().performClick()
            rule.onNodeWithText("档案偏好已保存。").assertIsDisplayed()
            rule.runOnIdle {
                assertEquals(listOf(PlaybackPreferences(lead = JsonPrimitive(5))), writes)
                assertEquals(original.copy(lead = JsonPrimitive(5)), editor.state.value.draft?.choice)
            }
        } finally { scope.cancel() }
    }

    @Test fun reminderExplainsHowToFindTheControlsWithoutOpeningPermissions() {
        rule.setContent {
            YangXiaTheme { ReminderDialog(true, { error("must not request permissions") }, {}) }
        }
        rule.onNode(hasText("长按通知", substring = true) and hasText("点通知回养夏", substring = true))
            .performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("锁屏通知", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("继续使用").assertIsDisplayed()
    }
}
