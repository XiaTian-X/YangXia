package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.day.DayScreen
import com.yangxia.app.day.EntryAction
import com.yangxia.app.day.PlanCalendar
import com.yangxia.app.day.RECEIPT_LOCK
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.LocalCollection
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.ConnectionForm
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import com.yangxia.app.network.HttpTrustState
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 合成档案及替身浏览器。测试不联网、不调用系统浏览器、登录或写入档案。 */
@RunWith(AndroidJUnit4::class)
class EntryGuidanceDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    @Test fun manualHelpBeforeLoginNeedsNeitherAddressNorHttpPermission() {
        val form = ConnectionForm()
        rule.setContent {
            YangXiaTheme {
                ConnectScreen(form, HttpTrustState(null), { error("不应触发明文许可") },
                    false, false, null, null, {}, {}, { _,_,_ -> error("不应登录") },
                    { _,_ -> error("不应绑定") }, { error("不应扫码") })
            }
        }
        rule.onNodeWithText("查看网页办理方法").performScrollTo().performClick()
        rule.onNodeWithText("无需登录 App 或扫码", substring = true).assertExists()
        rule.onNodeWithTag("entry-open").assertDoesNotExist()
        rule.onNodeWithText("知道了").performClick()
        rule.runOnIdle { form.editAddress("http://192.168.1.100:8080") }
        rule.onNodeWithTag("entry-guide").performScrollTo().performClick()
        rule.onNodeWithText("浏览器不能沿用", substring = true).assertExists()
        rule.onNodeWithTag("entry-open").assertDoesNotExist()
    }

    @Test fun onlyOpenTheDisplayedHttpsSiteAndRecoverFromBrowserFailure() {
        var address by mutableStateOf("https://home.test:8443/YX")
        val launched = mutableListOf<String>()
        rule.setContent {
            YangXiaTheme {
                EntryBrowser(address, true) { { url ->
                    launched += url
                    false
                } }
            }
        }
        rule.onNodeWithText("在手机浏览器补办").performClick()
        rule.onNodeWithTag("entry-address").assertTextEquals("https://home.test:8443/YX")
        rule.onNodeWithText("返回核对").performClick()
        assertTrue(launched.isEmpty())
        rule.onNodeWithTag("entry-guide").performClick()
        rule.runOnIdle { address = "https://home.test:8443/Family" }
        rule.onNodeWithTag("entry-open").assertDoesNotExist()
        rule.onNodeWithTag("entry-guide").performClick()
        rule.onNodeWithTag("entry-address").assertTextEquals("https://home.test:8443/Family")
        rule.onNodeWithTag("entry-open").performClick()
        rule.onNodeWithText("未能打开浏览器", substring = true).assertExists()
        rule.onNodeWithTag("entry-open").assertDoesNotExist()
        assertEquals(listOf("https://home.test:8443/Family/#/open"), launched)
    }

    @Test fun noBrowserOnlyShowsManualDirections() {
        rule.setContent { YangXiaTheme { EntryBrowser("https://home.test", true) { null } } }
        rule.onNodeWithText("查看网页办理方法").performClick()
        rule.onNodeWithTag("entry-open").assertDoesNotExist()
        rule.onNodeWithText("家庭与档案", substring = true).assertExists()
        rule.onNodeWithText("重新确定首次开始日", substring = true).assertExists()
        rule.onNodeWithText("继续补办", substring = true).assertExists()
    }

    @Test fun originalReportNeedsReceiptAndCurrentAuthorityBeforeShowingTheOriginalWeek() {
        val original = "2026-11-29 的不适记录已收到。第 1 段第 4 周（2026-11-23 起）仍需核对。点网页底栏「排课」→「去核对周复盘」。没看到时展开「其他待办与提醒」。办理后回「今天」刷新。"
        val p = CachedProfileEntity("p1", "合成甲", "a18", "样例", true, true, original, null, "")
        var waiting by mutableStateOf(true)
        var bound by mutableStateOf(false)
        var offline by mutableStateOf(false)
        val day = blankDay().copy(blocked = true, calendar = PlanCalendar(false, false, emptyList(), pilot = true, canManage = true))
        rule.setContent {
            YangXiaTheme {
                val controls = fixtureActions(p.profileId, p.age, day)
                val view = checkNotNull(controls.screen.view).copy(
                    pendingReportDates = if (waiting) listOf("2026-11-29") else emptyList(),
                )
                val actions = DayActions(DayScreen(view),controls.rules,controls.save,controls.hit,controls.open,{},offline = offline)
                TodayScreen(listOf(p),p,bound,emptyList(),emptyList(),null,false,null,null,
                    {},{},{ waiting = false },{},dayActions = actions)
            }
        }
        rule.onNodeWithText("2026-11-29 的不适记录还在本机").assertExists()
        rule.onNodeWithText("立即拨打 120", substring = true).assertIsDisplayed()
        rule.onNodeWithText(original).assertDoesNotExist()
        rule.onNodeWithTag("pending-report-sync").performScrollTo().performClick()
        rule.onNodeWithText(original).performScrollTo().assertIsDisplayed()
        rule.onNodeWithTag("pending-report-sync").assertDoesNotExist()
        rule.runOnIdle { offline = true }
        rule.onNodeWithText(original).assertDoesNotExist()
        rule.runOnIdle { offline = false; bound = true }
        rule.onNodeWithText(original).assertDoesNotExist()
        rule.onNodeWithText("有管理权限的人到网页「排课」，按页首提示", substring = true).assertExists()
    }

    @Test fun uploadFailureStillOffersRetryWithoutAnEntryHint() {
        val p = CachedProfileEntity("p1", "合成甲", "a18", "样例", true, false, null, null, "")
        var synced = 0
        rule.setContent {
            YangXiaTheme {
                val a = fixtureActions(p.profileId, p.age)
                val actions = DayActions(DayScreen(pendingDayCount = 2), a.rules, a.save, a.hit, a.open, { synced++ })
                TodayScreen(listOf(p), p, false, emptyList(), emptyList(), null, false, "补传失败", null,
                    {}, {}, {}, {}, dayActions = actions, entryAction = null)
            }
        }
        rule.onNodeWithText("查看原档限制").assertDoesNotExist()
        rule.onNodeWithText("若现在突发", substring = true).assertIsDisplayed()
        rule.onNodeWithText("还有 2 条当天记录待传，点此同步").performScrollTo().performClick()
        assertEquals(1, synced)
    }

    @Test fun restrictedReceiptAfterRestartNeedsNoCachedAnswersOrSessionDetails() {
        val profile = CachedProfileEntity("p1", "合成甲", "a13", "样例", true, false, null, null, "")
        rule.setContent {
            YangXiaTheme {
                val a = fixtureActions(profile.profileId, profile.age)
                val actions = DayActions(DayScreen(problem = RECEIPT_LOCK), a.rules, a.save, a.hit, a.open, {}, offline = true)
                TodayScreen(listOf(profile), profile, true, emptyList(), emptyList(), null, false, null, null,
                    {}, {}, {}, {}, dayActions = actions)
            }
        }
        rule.onNodeWithText("若现在突发", substring = true).assertIsDisplayed()
        rule.onNodeWithText("同时喊大人", substring = true).assertIsDisplayed()
        rule.onNodeWithText(RECEIPT_LOCK).assertExists()
        rule.onNodeWithText("立即同步").assertDoesNotExist()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
    }

    @Test fun localHoldHidesDetailsAndActionsUntilTheOwnersHealthIsVerified() {
        val p = CachedProfileEntity("p1","合成甲","a65","样例",true,false,null,null,"")
        val session = PendingSessionEntity("item","p1",null,"test",null,"","",null,null,0,0)
        var local by mutableStateOf(LocalCollection.CHECKING)
        rule.setContent {
            YangXiaTheme {
                TodayScreen(listOf(p), p, true, emptyList(), listOf(session), null, false, null, null,
                    {}, {}, {}, {}, pendingNotice = "2026-11-02 待传", receiptNotice = "2026-11-02 收件",
                    localCollection = local, suggestConsent = true)
            }
        }
        val help = rule.onNodeWithText("若现在突发", substring = true)
        val date = rule.onAllNodes(hasText("2026-11-02", substring = true))
        val upload = rule.onNodeWithText("立即同步")
        date.assertCountEquals(0)
        upload.assertDoesNotExist()
        rule.runOnIdle { local = LocalCollection.HEALTH }
        help.assertIsDisplayed()
        rule.onNodeWithText("站着先扶稳", substring = true).assertIsDisplayed()
        rule.onNodeWithText("安全后再同步", substring = true).assertDoesNotExist()
        rule.onNodeWithText("右上角「刷新」", substring = true).assertExists()
        date.assertCountEquals(0)
        rule.onNodeWithTag("practice-pending").assertDoesNotExist()
        rule.onNodeWithText("以后再说").assertDoesNotExist()
        rule.runOnIdle { local = LocalCollection.WITHDRAWN }
        help.assertDoesNotExist()
        date.assertCountEquals(0)
        rule.runOnIdle { local = LocalCollection.OPEN }
        date.assertCountEquals(2)
        upload.assertExists()
    }

    @Test fun entryReminderStillShowsStopAndSupplementaryChecks() {
        val p = CachedProfileEntity("p1", "合成甲", "a18", "样例", true, false, null, null, "")
        val day = blankDay()
        val pending = day.copy(blocked = true, pendingIds = listOf("prior-check"), pendingDates = mapOf("prior-check" to day.date))
        rule.setContent {
            YangXiaTheme {
                TodayScreen(listOf(p),p,false,emptyList(),emptyList(),null,false,null,null,
                    {},{},{},{}, dayActions = fixtureActions(p.profileId, p.age, pending),
                    entryAction = EntryAction.HISTORY_LOCKED, suggestConsent = true)
            }
        }
        rule.onNodeWithText("课照常练", substring = true).assertDoesNotExist()
        rule.onNodeWithText("按「今天」的状态和限制核对", substring = true).assertExists()
        rule.onNodeWithText("已停练，继续补完安全问题").assertExists()
        rule.onNodeWithText("补完之前的安全核对").assertExists()
        rule.onNodeWithText("查看原档限制").performScrollTo().performClick()
        rule.onNodeWithText("无需为补办新增当天记录", substring = true).assertExists()
        rule.onNodeWithText("补完之前的安全核对").assertExists()
    }

    @Test fun keepBothSyncButtonsAndNeverShowRestrictedDetailsOnBoundPhonesOrDuringConsent() {
        val p = CachedProfileEntity("p1","合成甲","a18","样例",true,false,null,null,"")
        val session = PendingSessionEntity("item", "p1", null, "test", null, "", "", null, null, 0, 0)
        var bound by mutableStateOf(false)
        var offline by mutableStateOf(false)
        var blocked by mutableStateOf(false)
        var synced = 0
        rule.setContent {
            YangXiaTheme {
                Box(Modifier.safeDrawingPadding()) {
                    val a = fixtureActions(p.profileId,p.age)
                    val actions = DayActions(DayScreen(pendingDayCount = 1),a.rules,a.save,a.hit,a.open,{ synced++ }, offline = offline)
                    TodayScreen(listOf(p),p,bound,emptyList(),listOf(session),null,false,null,null,
                        {},{},{synced++},{}, dayActions = actions, entryAction = EntryAction.HISTORY_LOCKED,
                        consentRequired = if (blocked) ConsentStatusDto(profileId = p.profileId, withdrawRequestedAt = "2026-12-14") else null)
                }
            }
        }
        val help = rule.onNodeWithText("若现在突发", substring = true)
        help.assertIsDisplayed()
        val upload = rule.onNodeWithText("立即同步")
        assertTrue(help.fetchSemanticsNode().boundsInRoot.bottom <= upload.fetchSemanticsNode().boundsInRoot.top)
        upload.performScrollTo().performClick()
        rule.onNodeWithText("还有 1 条当天记录待传，点此同步").performScrollTo().performClick()
        assertEquals(2, synced)
        rule.onNodeWithText("查看原档限制").performScrollTo().performClick()
        rule.onNodeWithText("不能清除旧授权历史", substring = true).assertExists()
        rule.runOnIdle { bound = true }
        rule.onNodeWithText("在哪里核对原档案？").performScrollTo().performClick()
        rule.onNodeWithText("用原账号登录养夏网页", substring = true).assertExists()
        rule.onNodeWithText("有管理权限的家人登录", substring = true).assertExists()
        rule.onNodeWithText("重新登录或绑定也不能解除限制", substring = true).assertExists()
        rule.onNodeWithTag("entry-details").assertDoesNotExist()
        rule.runOnIdle { offline = true }
        rule.onNodeWithText("在哪里核对原档案？").assertDoesNotExist()
        rule.onNodeWithText("收起网页核对方法").assertDoesNotExist()
        rule.runOnIdle { offline = false; blocked = true }
        help.assertDoesNotExist()
        upload.assertDoesNotExist()
        rule.onNodeWithText("在哪里核对原档案？").assertDoesNotExist()
        rule.onNodeWithText("收起网页核对方法").assertDoesNotExist()
    }
}
