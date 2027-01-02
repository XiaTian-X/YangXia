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
import com.yangxia.app.data.OnlineShortAction
import com.yangxia.app.data.OnlineShortChoice
import com.yangxia.app.data.OnlineShortSetting
import com.yangxia.app.data.ShortNotice
import com.yangxia.app.network.HttpTrustState
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.SettingsScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 合成清单只验证操作、提示和回调边界。真实解码、缓存、播放器另验。 */
@RunWith(AndroidJUnit4::class)
class OnlineShortSettingsDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val initial = OnlineShortChoice(
        "p", "scope", "token", "female", 2L, synthetic = true, until = 1_900_000_000_000L,
        bytes = 1_700_000, bundled = false, installed = false, selected = false,
        downloading = false, upgrade = false, dismissed = false, latest = true, frozen = false,
    )
    private val card = mutableStateOf(OnlineShortSetting(listOf(initial), null))
    private val prefs = mutableStateOf(DevicePrefs())
    private val calls = mutableListOf<OnlineShortAction>()

    @Before fun setup() {
        assumeTrue("只在隔离包验证", InstrumentationRegistry.getInstrumentation().targetContext.packageName != "com.yangxia.app")
        rule.setContent {
            YangXiaTheme {
                Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                    SettingsScreen(
                        serverUrl = "https://example.invalid", trust = HttpTrustState(null),
                        onReviewHttp = {}, profileCode = "test", playbackEditor = null, sampleError = null,
                        pendingSessionCount = 0, allowTailscale = false, devicePrefs = prefs.value,
                        busy = false, message = null, error = null, onBack = {}, onToggleTailscale = {},
                        onUpdateDevicePrefs = { prefs.value = it(prefs.value) },
                        onStopSample = {}, onTestOfflineVoice = {}, onOpenReminders = {}, onLogout = {},
                        onlineShort = card.value, onOnlineShort = { selected, action ->
                            calls.add(action)
                            val next = when (action) {
                                OnlineShortAction.DOWNLOAD -> selected.copy(installed = true)
                                OnlineShortAction.USE -> selected.copy(selected = true)
                                OnlineShortAction.RESTORE -> selected.copy(selected = false)
                                OnlineShortAction.DELETE -> initial
                                else -> selected
                            }
                            card.value = OnlineShortSetting(listOf(next), null)
                        },
                    )
                }
            }
        }
    }

    @Test fun downloadPreviewAndExplicitUseAreSeparateAndRestoreKeepsTheDownload() {
        rule.onNodeWithText("另一个女声版本").performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("合成声音", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("short-use").assertDoesNotExist()
        rule.onNodeWithTag("short-download").performScrollTo().assertTextContains("1.7 MB", substring = true).performClick()
        rule.onNodeWithTag("short-preview").performScrollTo().performClick()
        rule.runOnIdle { assertEquals(listOf(OnlineShortAction.DOWNLOAD, OnlineShortAction.PREVIEW), calls) }
        rule.onNodeWithTag("short-use").performScrollTo().performClick()
        rule.onNodeWithText("下次新开练使用", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("short-delete").assertDoesNotExist()
        rule.onNodeWithTag("short-restore").performScrollTo().performClick()
        rule.onNodeWithTag("short-delete").performScrollTo().performClick()
        rule.onNodeWithTag("short-download").performScrollTo().assertIsEnabled()
        rule.runOnIdle { assertEquals(DevicePrefs(), prefs.value) }
    }

    @Test fun sharedDownloadsExplainUseAndConfirmDeletionOnlyWhenShared() {
        val shared = initial.copy(installed = true, sharedVersions = 2)
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(shared.copy(selectedElsewhere = true)), null) }
        rule.onNodeWithText("另一个版本已选用", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("short-delete").assertDoesNotExist()
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(shared.copy(frozen = true)), null) }
        rule.onNodeWithText("上次跟练还要用", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("short-delete").assertDoesNotExist()
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(shared), null) }
        rule.onNodeWithTag("short-delete").performScrollTo().performClick()
        rule.onNodeWithText("这 2 个版本", substring = true).assertIsDisplayed()
        rule.onNodeWithText("取消").performClick()
        rule.runOnIdle { assertTrue(calls.isEmpty()) }
        rule.onNodeWithTag("short-delete").performScrollTo().performClick()
        rule.onNodeWithText("确认删除").performClick()
        rule.runOnIdle { assertEquals(listOf(OnlineShortAction.DELETE), calls) }
    }

    @Test fun familyRecommendationDistinguishesSameNameWithoutSwitchingOrStartingDownload() {
        rule.runOnIdle {
            card.value = OnlineShortSetting(listOf(
                initial.copy(recommended = true, edition = "e3a46217"),
                initial.copy(token = "other", edition = "ec6af597"),
            ), null)
        }
        rule.onNodeWithText("家庭推荐 · 系列 e3a46217", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("系列 ec6af597", substring = true).performScrollTo().assertIsDisplayed()
        rule.runOnIdle { assertTrue(calls.isEmpty()) }
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(initial.copy(
            bundled = true, recommended = true, edition = "fa6c1024",
        )), null) }
        rule.onNodeWithText("家庭推荐 · 系列 fa6c1024", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("short-download").assertDoesNotExist()
        rule.runOnIdle { assertTrue(calls.isEmpty()) }
    }

    @Test fun stopAndContentWarningsOnlyNameTheAffectedToneAndDoNotOfferBlockedAudio() {
        rule.runOnIdle {
            card.value = OnlineShortSetting(listOf(initial.copy(installed = true, selected = true)),
                ShortNotice.STOPPED, toneNotices = mapOf("male" to ShortNotice.STOPPED))
        }
        rule.onNodeWithText("男声 · 原口令版已停止新用", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("女声 · 下次新开练使用", substring = true).performScrollTo().assertIsDisplayed()
        rule.runOnIdle {
            card.value = OnlineShortSetting(listOf(initial), null, contentBlockedTones = setOf("female"),
                blockedBundledTones = setOf("female"))
        }
        rule.onNodeWithText("女声 · 指定口令内容已停用", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("sample-voice").performScrollTo().assertIsNotEnabled()
        rule.onNodeWithTag("short-download").performScrollTo().assertIsEnabled()
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(initial), null, contentStateUnknown = true) }
        rule.onNodeWithText("暂时无法核实口令", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("short-download").performScrollTo().assertIsNotEnabled()
        rule.onNodeWithTag("sample-voice").performScrollTo().assertIsNotEnabled()
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(initial.copy(installed = true)), null, contentStateUnknown = true) }
        rule.onNodeWithTag("short-preview").performScrollTo().assertIsNotEnabled()
        rule.onNodeWithTag("short-use").performScrollTo().assertIsNotEnabled()
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(initial.copy(installed = true, selected = true)), null, contentStateUnknown = true) }
        rule.onNodeWithTag("short-restore").performScrollTo().assertIsEnabled()
        rule.runOnIdle { assertTrue(calls.isEmpty()) }
    }

    @Test fun deselectingAnotherDownloadNeverPromisesToRestoreBlockedBuiltInAudio() {
        val selected = initial.copy(installed = true, selected = true, sharedVersions = 2)
        val shared = initial.copy(token = "shared", installed = true, sequence = 1, latest = false,
            sharedVersions = 2, selectedElsewhere = true)
        rule.runOnIdle {
            card.value = OnlineShortSetting(listOf(selected, shared), null, contentBlockedTones = setOf("female"),
                blockedBundledTones = setOf("female"))
        }
        rule.onNodeWithText("恢复内置", substring = true).assertDoesNotExist()
        rule.onNodeWithText("点「取消选用下载版」", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("不会恢复已停用的内置女声", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("builtin-only-switch").performScrollTo().performClick()
        rule.onNodeWithText("暂用内置", substring = true).assertDoesNotExist()
        rule.onNodeWithText("下载版暂不播放", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("sample-voice").assertIsNotEnabled()
        rule.onNodeWithTag("short-restore").assertTextContains("取消选用下载版").performScrollTo().performClick()
        rule.runOnIdle { assertEquals(listOf(OnlineShortAction.RESTORE), calls) }
    }

    @Test fun unlabelledStoppedRootDoesNotOfferToPreviewOrRestoreIt() {
        rule.runOnIdle {
            card.value = OnlineShortSetting(listOf(initial.copy(installed = true, selected = true)), null,
                blockedRoot = true)
        }
        rule.onNodeWithText("本机内置口令已停用", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("sample-voice").assertIsNotEnabled()
        rule.onNodeWithTag("short-preview").assertIsEnabled()
        rule.onNodeWithTag("short-restore").assertTextContains("取消选用下载版").performScrollTo().performClick()
        rule.runOnIdle { assertEquals(listOf(OnlineShortAction.RESTORE), calls) }
    }

    @Test fun discoverTheOtherToneWithoutDownloadingOrClaimingABundledDuplicate() {
        val male = initial.copy(timbre = "male", token = "male")
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(initial, male), null) }
        rule.onNodeWithText("男声有可下载版本", substring = true).performScrollTo().assertIsDisplayed()
        rule.runOnIdle { assertEquals("female", prefs.value.shortTimbre) }
        rule.onNodeWithTag("short-timbre-male").performScrollTo().performClick()
        rule.onNodeWithText("女声有可下载版本", substring = true).performScrollTo().assertIsDisplayed()
        rule.runOnIdle {
            assertEquals("male", prefs.value.shortTimbre)
            assertTrue(calls.isEmpty())
            card.value = OnlineShortSetting(listOf(male, initial.copy(bundled = true)), null)
        }
        rule.onNodeWithText("女声有可下载版本", substring = true).assertDoesNotExist()
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(male, initial.copy(installed = true)), null) }
        rule.onNodeWithText("女声有可下载版本", substring = true).assertDoesNotExist()
        rule.runOnIdle { assertTrue(calls.isEmpty()) }
    }

    @Test fun noDuplicateDownloadOrSilentSwitchAndRecordingPreferencesAreIndependent() {
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(initial.copy(bundled = true)), null) }
        rule.onNodeWithText("已内置，无需下载", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("short-download").assertDoesNotExist()
        rule.runOnIdle { card.value = OnlineShortSetting(listOf(initial), ShortNotice.RETRY) }
        rule.onNodeWithText("口令更新未完成", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("builtin-only-switch").performScrollTo().performClick()
        rule.onNodeWithTag("short-download").performScrollTo().assertIsNotEnabled()
        rule.onNodeWithText("进阶设置").performScrollTo().performClick()
        rule.onNodeWithTag("same-voice-text-only").performScrollTo().assertIsOff().performClick()
        rule.runOnIdle {
            assertTrue(calls.isEmpty())
            assertEquals(DevicePrefs(forceOfflineVoice = true, sameVoiceTextOnly = true), prefs.value)
        }
    }
}
