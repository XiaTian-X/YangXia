package com.yangxia.app

import com.yangxia.app.ui.screens.ConsentGateCard

import android.graphics.Bitmap
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeUp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.consent.ConsentHaveDto
import com.yangxia.app.consent.ConsentItemDto
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.ConsentNoticeDto
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.ConsentStep
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.screens.ConsentMode
import com.yangxia.app.ui.screens.ConsentScreen
import com.yangxia.app.ui.screens.ConsentSettingsSection
import com.yangxia.app.ui.screens.LostScreen
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.screens.UpgradeScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * 安全与适配 S1d 真机核对（K60）：告知要滚到底才能勾、才能确认；今天页缺确认 / 等别人 / 撤回了都不给开练；
 * 请升级、绑定失效、档案没了三屏；设置里的撤回；档案没了以后本机清干净。截图在应用外部目录 ConsentUi/。
 */
@RunWith(AndroidJUnit4::class)
class ConsentUiDeviceTest {

    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val ctx = InstrumentationRegistry.getInstrumentation().targetContext

    private val longText = (listOf("这份计划不是医学建议，不能替代医生的判断；计划目前未经专业审核。", "## 安全须知", "### 先问医生的情况") +
        (1..30).map { "- 第 $it 条：突发**胸痛、胸闷**，在中国大陆立即拨打 120，不等症状缓解，不自行驾车" } + "这份计划的边界：一般性参考。").joinToString("\n")

    private fun shot(name: String) {
        runCatching {
            rule.waitForIdle()
            val dir = File(ctx.getExternalFilesDir(null), "ConsentUi").apply { mkdirs() }
            rule.onRoot().captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, File(dir, "$name.png").outputStream())
        }.onFailure { Log.w("ConsentUi", "截图没成：$name", it) }
    }

    private fun safe(content: @Composable () -> Unit) {
        rule.setContent { YangXiaTheme { Box(Modifier.fillMaxSize().safeDrawingPadding().testTag("safe-area")) { content() } } }
    }

    /** 这段字整个在安全区里（没被状态栏、手势条、屏幕边切掉）。 */
    private fun inside(text: String) {
        val root = rule.onNodeWithTag("safe-area").fetchSemanticsNode().boundsInRoot
        val b = rule.onNodeWithText(text, substring = true).fetchSemanticsNode().boundsInRoot
        Log.i("ConsentUi", "$text：$b / $root")
        assertTrue("「$text」在屏幕里（$b / $root）", b.left >= root.left - 1 && b.right <= root.right + 1 && b.top >= root.top - 1 && b.bottom <= root.bottom + 1 && b.width > 0 && b.height > 0)
    }

    private fun item(kind: String, by: String, st: String, can: Boolean) = ConsentItemDto(kind = kind, by = by, status = st, version = "v-$kind", canConfirm = can, have = ConsentHaveDto("v", "2026-12-01", "网页·当面"))
    private fun status(age: String, managed: Boolean, vararg items: ConsentItemDto, withdrawn: String? = null) = ConsentStatusDto(
        "p1", age, managed, withdrawn, items.toList(),
        listOf(ConsentNoticeDto("健康信息", "本人", "训练", "v-健康信息", "存在哪、谁能读到：服务器\n" + longText), ConsentNoticeDto("风险告知", "本人", "训练", "v-风险告知", longText)),
    )

    private val profile = CachedProfileEntity("p1", "夏老", "a65", "65岁以上-椅子辅助版", true, false, null, null, "2026-12-01T00:00:00Z")

    @Test
    fun 换档案或换版本或换用途要重新勾选() {
        var pid by mutableStateOf("p1")
        var version by mutableStateOf("v-风险告知")
        var scope by mutableStateOf("菜单")
        var opened by mutableStateOf(false)
        val base = status("a13", false, item("风险告知", "本人", "缺", true).copy(scope = "菜单"))
        val s = base.copy(notices = listOf(ConsentNoticeDto("风险告知", "本人", "菜单", "v-风险告知", "菜单须知")))
        safe {
            if (!opened) Column { ConsentSettingsSection(s, 0, false, {}, {}, {}, onMenu = { opened = true }) }
            else ConsentScreen("代号", ConsentStep("风险告知", version, "同一段正文", scope), 0, 1,
                ConsentMode.RECORD, false, false, null, {}, {}, profileId = pid)
        }
        rule.onNodeWithText("看菜单须知").performClick()
        rule.waitForIdle()
        inside("确认菜单须知，返回设置")
        rule.onNodeWithTag("consent-check").performClick()
        rule.onNodeWithTag("consent-ok").assertIsEnabled()
        rule.runOnIdle { pid = "p2" }
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
        rule.onNodeWithTag("consent-check").performClick()
        rule.onNodeWithTag("consent-ok").assertIsEnabled()
        rule.runOnIdle { version = "新" }
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
        rule.onNodeWithTag("consent-check").performClick()
        rule.onNodeWithTag("consent-ok").assertIsEnabled()
        rule.runOnIdle { scope = "训练" }
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
    }

    @Test
    fun 菜单入口限本人_不能替监护人_撤回或旧服务端不显示() {
        val menu = item("风险告知", "本人", "缺", true).copy(scope = "菜单", have = null)
        val guardian = menu.copy(by = "监护人", canConfirm = false)
        val training = status("a13", false, item("风险告知", "本人", "齐", true))
        val teen = training.copy(
            items = training.items + listOf(menu, guardian),
            notices = training.notices + ConsentNoticeDto("风险告知", "本人", "菜单", "v-风险告知", "菜单须知"),
        )
        var current by mutableStateOf(teen)
        safe { Column { ConsentSettingsSection(current, 0, false, {}, {}, {}) } }
        rule.onNodeWithText("看菜单须知").assertExists()
        rule.onNodeWithText("监护人 · 请在网页上确认").assertExists()
        rule.runOnIdle { current = teen.copy(items = listOf(menu.copy(canConfirm = false), guardian.copy(canConfirm = true))) }
        rule.onNodeWithText("看菜单须知").assertDoesNotExist()
        rule.onNodeWithText("本人 · 请孩子用绑定手机，在「设置 → 菜单的安全须知」点「看菜单须知」亲自确认").assertExists()
        rule.onNodeWithText("自己的账号", substring = true).assertDoesNotExist()
        rule.runOnIdle { current = current.copy(managed = true) }
        rule.onNodeWithText("看菜单须知").assertDoesNotExist()
        rule.onNodeWithText("本人 · 请本人用自己的账号或绑定的手机确认").assertExists()
        rule.runOnIdle { current = teen.copy(withdrawRequestedAt = "2026-12-03T00:00:00Z") }
        rule.onNodeWithText("菜单的安全须知").assertDoesNotExist()
        rule.onNodeWithText("看菜单须知").assertDoesNotExist()
        rule.runOnIdle { current = training }
        rule.onNodeWithText("菜单的安全须知").assertDoesNotExist()
        rule.onNodeWithText("看菜单须知").assertDoesNotExist()
        rule.onNodeWithText("再看一遍全文").assertExists()
    }

    @Test
    fun 告知滚到底才能勾_勾了才能确认_第二条重新来() {
        val steps = listOf(ConsentStep("健康信息", "v1", "发给谁：DeepSeek\n$longText"), ConsentStep("风险告知", "v2", longText))
        var index by mutableStateOf(0)
        var confirmed = 0
        safe {
            ConsentScreen("夏老", steps[index], index, 2, ConsentMode.RECORD, big = true, busy = false, error = null, onConfirm = { confirmed++; if (index == 0) index = 1 }, onBack = {})
        }
        rule.waitForIdle()
        rule.onNodeWithText("往下看完，才能勾").assertExists()
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
        rule.onNodeWithTag("consent-check").performClick() // 没看完点了没用
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
        shot("确认页-没看完")
        inside("确认，看下一条")
        repeat(25) { rule.onNodeWithTag("consent-text").performTouchInput { swipeUp(durationMillis = 80) } }
        rule.waitForIdle()
        rule.onNodeWithText("记成：本人 · 手机").assertExists()
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled() // 看完了还没勾
        rule.onNodeWithTag("consent-check").performClick()
        rule.onNodeWithTag("consent-ok").assertIsEnabled()
        shot("确认页-看完了")
        rule.onNodeWithTag("consent-ok").performClick()
        rule.waitForIdle()
        assertEquals(1, confirmed)
        // 第二条：从头看，勾没带过来
        rule.onNode(hasText("第 2 条，共 2 条", substring = true)).assertExists()
        rule.onNodeWithText("往下看完，才能勾").assertExists()
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
    }

    @Test
    fun 旧急救须知保留原文_不能确认成新版或标记本机已读() {
        val body = "胸痛、胸闷、胸口发紧（**坐下休息几分钟仍不缓解，或者伴有大汗、气短**）"
        var mode by mutableStateOf(ConsentMode.RECORD)
        var returned = false
        safe { ConsentScreen("长者样例", ConsentStep("风险告知","old",body), 0, 1, mode, true, false, null,
            { error("旧文不能记为确认") }, { returned = true }) }
        for (next in listOf(ConsentMode.RECORD, ConsentMode.LOCAL, ConsentMode.READ)) {
            rule.runOnIdle { mode = next }
            rule.onNodeWithText("旧版，仅供查阅", substring = true).assertIsDisplayed()
            rule.onNodeWithText("练之前先看完", substring = true).assertDoesNotExist()
            rule.onNodeWithText("立即打 120", substring = true).assertIsDisplayed()
            rule.onNodeWithText("坐下休息几分钟仍不缓解", substring = true).assertExists()
            rule.onNodeWithTag("consent-ok").assertDoesNotExist()
            rule.onNodeWithTag("consent-check").assertDoesNotExist()
        }
        rule.onNodeWithText("返回").performClick()
        assertTrue(returned)
    }

    @Test
    fun 未撤回提示和取课错误并列_设置与待确认入口都可用() {
        val required = status("a65", true, item("健康信息", "本人", "齐", true), item("风险告知", "本人", "过期", true))
        val readback = "服务器当前未显示撤回。如仍要撤回，请到「设置 → 不想用了」办理。"
        val error = "没取到今天的课程。请联网后点右上角「刷新」。"
        var settings = 0
        var opened = 0
        safe {
            TodayScreen(listOf(profile), profile, true, emptyList(), emptyList(), null, false, error, readback,
                {}, {}, {}, { settings++ }, consentRequired = required, onOpenConsent = { opened++ })
        }
        inside(error)
        inside(readback)
        shot("withdrawal-readback")
        rule.onNodeWithText("撤回结果待核对").assertDoesNotExist()
        rule.onNodeWithText("设置").performClick()
        rule.onNodeWithText("去看、确认").performScrollTo().performClick()
        assertEquals(1, settings)
        assertEquals(1, opened)
    }

    @Test
    fun 本机待传与新版确认可分开处理_撤回时不展示日期和同步键() {
        val risk = item("风险告知", "本人", "过期", true)
        val required = status("a65", true, item("健康信息", "本人", "齐", true), risk)
        var state by mutableStateOf(required)
        var pending by mutableStateOf(true)
        var sync = 0
        var signs = 0
        safe {
            TodayScreen(listOf(profile), profile, true, emptyList(), emptyList(), null, false, null, null,
                {}, {}, { sync++; pending = false }, {}, consentRequired = state, onOpenConsent = { signs++ },
                pendingNotice = "还没核实 2026-11-02 的记录。".takeIf { pending },
                receiptNotice = "2026-11-02 · 练习记录已收到。".takeUnless { pending })
        }
        val urgent = rule.onNodeWithText("若现在突发", substring = true)
        urgent.assertIsDisplayed()
        rule.onNodeWithText("站着先扶稳", substring = true).assertIsDisplayed()
        val syncAction = rule.onNodeWithText("联网后核对")
        assertTrue(urgent.fetchSemanticsNode().boundsInRoot.bottom <= syncAction.fetchSemanticsNode().boundsInRoot.top)
        syncAction.performScrollTo().performClick()
        urgent.assertExists()
        rule.onNodeWithText("2026-11-02 · 练习记录已收到", substring = true).assertExists()
        rule.onNodeWithText("新版安全须知待本人确认").assertExists()
        rule.onNodeWithText("去看、确认").performScrollTo().performClick()
        assertEquals(1, sync)
        assertEquals(1, signs)
        rule.runOnIdle { state = required.copy(withdrawRequestedAt = "2026-11-04") }
        urgent.assertDoesNotExist()
        rule.onNodeWithText("2026-11-02", substring = true).assertDoesNotExist()
        rule.runOnIdle { pending = true }
        rule.onNodeWithText("2026-11-02", substring = true).assertDoesNotExist()
        rule.onNodeWithText("联网后核对").assertDoesNotExist()
        rule.onNodeWithText("已撤回，暂停收记录", substring = true).assertExists()
    }

    @Test
    fun 往日不适受限回执先给条件式提示_不当作正在发病或今天已放行() {
        val teen = profile.copy(age = "a13", product = "13-17岁-纯徒手版")
        val health = item("健康信息", "本人", "齐", true)
        val risk = item("风险告知", "本人", "过期", true)
        var required by mutableStateOf(status("a13", true, health, risk))
        safe {
            TodayScreen(listOf(teen), teen, true, emptyList(), emptyList(), null, false, null, null,
                {}, {}, {}, {}, consentRequired = required,
                receiptNotice = "2026-12-31 · 只收到不适记录，这项活动没计入。")
        }
        val help = rule.onNodeWithText("若现在突发", substring = true)
        help.assertIsDisplayed()
        rule.onNodeWithText("同时喊大人", substring = true).assertIsDisplayed()
        val received = rule.onNodeWithText("2026-12-31", substring = true)
        assertTrue(help.fetchSemanticsNode().boundsInRoot.bottom <= received.fetchSemanticsNode().boundsInRoot.top)
        rule.onNodeWithText("请先停练").assertDoesNotExist()
        rule.onNodeWithText("去看、确认").performScrollTo().assertIsEnabled()
        rule.runOnIdle { required = status("a13", true, health.copy(needsHealthUpdate = true, status = "过期"), risk) }
        received.assertDoesNotExist()
        rule.onNodeWithText("只收到不适记录", substring = true).assertDoesNotExist()
        rule.onNodeWithText("联网后核对").assertDoesNotExist()
    }

    @Test
    fun 青少年代管和独立档的家人都不能在这台手机代签() {
        val teen = profile.copy(age = "a13", product = "13-17岁-纯徒手版")
        val child = item("风险告知", "本人", "缺", false)
        val guardian = item("风险告知", "监护人", "过期", false)
        var state by mutableStateOf(status("a13", true, child, guardian))
        safe {
            TodayScreen(listOf(teen), teen, false, emptyList(), emptyList(), null, false, null, null,
                {}, {}, {}, {}, consentRequired = state, onOpenConsent = { error("不能代签") })
        }
        val attended = rule.onNodeWithText("孩子在场且登记监护人的网页有「本人在场，一起看」", substring = true)
        attended.performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("其他家庭成员有管理权限也不能代签", substring = true).assertExists()
        rule.onNodeWithText("去看、确认").assertDoesNotExist()
        rule.runOnIdle { state = state.copy(managed = false) }
        attended.assertDoesNotExist()
        rule.onNodeWithText("用孩子自己的手机扫码绑定", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("关联的本人账号", substring = true).assertDoesNotExist()
        rule.onNodeWithText("去看、确认").assertDoesNotExist()
    }

    @Test
    fun 青少年本人先办提示登记监护人_另端先办仅提示本人() {
        val child = profile.copy(age = "a13", product = "13-17岁-纯徒手版")
        val self = item("风险告知", "本人", "齐", true)
        val guardian = item("风险告知", "监护人", "过期", false)
        var required by mutableStateOf(status("a13", true, self, guardian))
        var reload = 0
        safe {
            TodayScreen(listOf(child), child, true, emptyList(), emptyList(), null, false, null, null,
                {}, { reload++ }, {}, {}, consentRequired = required)
        }
        rule.onNodeWithText("本人已确认，还差监护人这一份").assertExists()
        rule.onNodeWithText("请登记监护人用自己的网页账号确认", substring = true).assertExists()
        rule.onNodeWithText("去看、确认").assertDoesNotExist()
        rule.onNodeWithText("确认好了，再取一次").performScrollTo().performClick()
        assertEquals(1, reload)
        rule.runOnIdle { required = status("a13", true, self.copy(status = "过期"), guardian.copy(status = "齐")) }
        rule.onNodeWithText("本人已确认，还差监护人这一份").assertDoesNotExist()
        rule.onNodeWithText("去看、确认").assertExists()
        rule.onNodeWithText("新版安全须知待本人确认").assertExists()
    }

    @Test
    fun 告知短到不用滚的_直接能勾() {
        safe { ConsentScreen("小夏", ConsentStep("风险告知", "v", "很短的一段。"), 0, 1, ConsentMode.LOCAL, false, false, null, {}, {}) }
        rule.waitForIdle()
        rule.onNodeWithText("只在这台手机上记，不传上去").assertExists()
        rule.onNodeWithTag("consent-check").performClick()
        rule.onNodeWithTag("consent-ok").assertIsEnabled()
    }

    @Test
    fun 今天页_缺确认等别人撤回了都不给开练_换服务商不停课() {
        var required by mutableStateOf<ConsentStatusDto?>(status("a65", true, item("健康信息", "本人", "齐", true), item("风险告知", "本人", "缺", true)))
        var suggest by mutableStateOf(false)
        var opened = 0
        safe {
            TodayScreen(
                profiles = listOf(profile), activeProfile = profile, isMobileBound = true, courses = listOf(CachedCourseEntity("c1", "p1", "c", "课", 1, 1, "A", false, "h", "{}", null, "active", null, "t")), pendingSessions = emptyList(), clockSkewAlert = null,
                busy = false, error = null, message = null, onSelectProfile = {}, onRefresh = {}, onSyncPending = {}, dayActions = fixtureActions(profile.profileId, profile.age), onOpenSettings = {},
                consentRequired = required, suggestConsent = suggest, onOpenConsent = { opened++ }, onSuggestLater = { suggest = false },
            )
        }
        rule.waitForIdle()
        inside("去看、确认")
        rule.onNodeWithText("去看、确认").performClick()
        assertEquals(1, opened)
        rule.onNodeWithText("第 1 周 · A 日", substring = true).assertDoesNotExist()
        rule.onNodeWithText("今天适合练吗？").assertDoesNotExist() // 底下的开始按钮（样例课是空的，按钮会写这句）
        shot("今天页-缺确认")
        required = status("a65", true, item("健康信息", "本人", "齐", false), item("风险告知", "本人", "缺", false))
        rule.waitForIdle()
        rule.onNodeWithText("这是你的手机，替不了本人", substring = true).assertExists()
        inside("确认好了，再取一次")
        shot("今天页-管理员的手机")
        required = status("a65", true, item("健康信息", "本人", "缺", true), withdrawn = "2026-12-02T00:00:00Z")
        rule.waitForIdle()
        inside("点错了：重新看完、确认")
        shot("今天页-撤回了")
        rule.onNodeWithText("今天适合练吗？").assertDoesNotExist()
        required = null
        suggest = true
        rule.waitForIdle()
        rule.onNodeWithText("今天适合练吗？").assertExists()
        inside("看一遍、确认")
        rule.onNodeWithText("健康信息的说明或接收方有更新", substring = true).assertExists()
        rule.onNodeWithText("课照常练", substring = true).assertDoesNotExist()
        rule.onNodeWithText("按「今天」的状态和限制核对", substring = true).assertExists()
        shot("今天页-健康信息更新")
        rule.onNodeWithText("以后再说").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("看一遍、确认").assertDoesNotExist()
    }

    @Test
    fun 请升级_绑定失效_档案没了() {
        var which by mutableStateOf("upgrade")
        var pending by mutableStateOf(2)
        safe {
            when (which) {
                "upgrade" -> UpgradeScreen("2.0", 2, 3, pending, false, null, null, true, { pending = 0 }, {}, {})
                else -> LostScreen(which, false, {}, {})
            }
        }
        rule.waitForIdle()
        listOf("不要先卸载", "还有 2 条记录没传", "装好了，再试一次").forEach { inside(it) }
        shot("请升级")
        rule.onNodeWithText("若现在有急症", substring = true).assertExists()
        rule.onNodeWithText("现在传").performScrollTo().assertIsDisplayed().assertIsEnabled().performClick()
        rule.runOnIdle { assertEquals(0, pending) }
        rule.onNodeWithText("若现在有急症", substring = true).assertDoesNotExist()
        rule.onNodeWithText("请覆盖安装，保留本机待核记录。").performScrollTo().assertIsDisplayed()
        pending = 2
        which = "bound"
        rule.waitForIdle()
        listOf("这台手机的绑定失效了", "扫码重新绑定").forEach { inside(it) }
        rule.onNodeWithText("不要了，清掉").assertDoesNotExist()
        shot("绑定失效")
        which = "gone"
        rule.waitForIdle()
        listOf("档案访问权限已变化", "查看当前可用档案").forEach { inside(it) }
        shot("档案没了")
    }

    @Test
    fun 助手更新在今天和设置分别说明用途与返回页() {
        var settings by mutableStateOf(false)
        safe {
            ConsentScreen("合成甲", ConsentStep("健康信息", "new", "模拟更新"), 0, 1,
                ConsentMode.RECORD, true, false, null, {}, {}, assistantUpdate = true, returnToSettings = settings)
        }
        rule.onNodeWithText("使用助手前再确认", substring = true).assertIsDisplayed()
        rule.onNodeWithText("练之前先看完", substring = true).assertDoesNotExist()
        inside("确认，返回今天")
        rule.onNodeWithTag("consent-check").performClick()
        rule.onNodeWithTag("consent-ok").assertIsEnabled()
        rule.runOnIdle { settings = true }
        rule.onNodeWithText("确认，返回今天").assertDoesNotExist()
        rule.onNodeWithText("使用助手前再确认", substring = true).assertIsDisplayed()
        rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
        inside("确认，返回设置")
    }

    @Test
    fun 设置区分助手更新和训练必需_全文只读_另一端办结不重复提交() {
        val health = item("健康信息", "本人", "过期", true)
        val risk = item("风险告知", "本人", "齐", true)
        val channel = status("a65", true, health, risk)
        var shown by mutableStateOf(channel)
        var current by mutableStateOf<ConsentStatusDto?>(channel)
        var opened = 0
        var read = 0
        safe {
            Column {
                ConsentSettingsSection(shown, 0, false, { read++ }, {}, {},
                    assistantUpdate = current, onOpenSuggested = { opened++ })
            }
        }
        val open = rule.onNodeWithText("查看助手更新并确认")
        rule.onNodeWithText("仅使用助手前需确认", substring = true).assertIsDisplayed()
        rule.onNodeWithText("「再看一遍全文」只供阅读", substring = true).assertExists()
        rule.onNodeWithText("再看一遍全文").performClick()
        assertEquals(1, read)
        assertEquals(0, opened)
        open.assertIsDisplayed().performClick()
        assertEquals(1, opened)
        rule.runOnIdle { current = null }
        open.assertDoesNotExist()
        rule.onNodeWithText("请回「今天」刷新，再到「设置」核对", substring = true).assertExists()
        rule.runOnIdle { shown = status("a65", true, health.copy(needsHealthUpdate = true), risk) }
        rule.onNodeWithText("训练前需本人确认", substring = true).assertExists()
        rule.onNodeWithText("仅使用助手前需确认", substring = true).assertDoesNotExist()
        rule.runOnIdle { shown = status("a65", true, health, risk.copy(status = "过期")) }
        rule.onNodeWithText("请先办好训练缺项", substring = true).assertExists()
        open.assertDoesNotExist()
        rule.runOnIdle { shown = status("a65", true, health.copy(status = "齐"), risk) }
        open.assertDoesNotExist()
        rule.onNodeWithText("需本人确认", substring = true).assertDoesNotExist()
    }

    @Test
    fun 独立青少年助手更新_家长手机只指网页和孩子绑定手机() {
        val child = item("健康信息", "本人", "过期", false)
        val guardian = child.copy(by = "监护人")
        val family = status("a13", false, child, guardian)
        safe {
            Column {
                ConsentSettingsSection(family, 0, false, {}, {}, {},
                    assistantUpdate = family, onOpenSuggested = { error("不应代签") })
            }
        }
        rule.onNodeWithText("孩子本人用绑定手机到「设置 → 确认过的」", substring = true).assertExists()
        rule.onNodeWithText("使用助手前请登记监护人到手机网页「档案」", substring = true).assertExists()
        rule.onNodeWithText("查看助手更新并确认").assertDoesNotExist()
        rule.onNodeWithText("训练前", substring = true).assertDoesNotExist()
    }

    @Test
    fun 本人提交结果未核实_只刷新不提示重新办理() {
        val pending = status("a65", true, item("风险告知", "本人", "过期", true)).copy(notices = emptyList())
        var reload = 0
        safe {
            TodayScreen(listOf(profile), profile, true, emptyList(), emptyList(), null, false, null, null,
                {}, { reload++ }, {}, {}, consentRequired = pending, onOpenConsent = { error("不得重复签署") })
        }
        rule.onNodeWithText("确认结果待核对，暂时不能取课").assertExists()
        rule.onNodeWithText("确认好了，再取一次").assertDoesNotExist()
        rule.onNodeWithText("去看、确认").assertDoesNotExist()
        rule.onNodeWithText("联网刷新核对").performScrollTo().performClick()
        assertEquals(1, reload)
    }

    @Test
    fun 青少年撤回后缺告知正文时提示本人刷新而非只等家长() {
        val family = status("a13", true, item("健康信息", "本人", "缺", true),
            item("健康信息", "监护人", "缺", false), withdrawn = "2026-12-27T01:00:00Z").copy(notices = emptyList())
        var reads = 0
        safe { ConsentGateCard(com.yangxia.app.consent.TodayGate.WITHDRAWN, family, "样例", false, {}, { reads++ }) }
        rule.onNodeWithText("还没取到本人要看的最新告知", substring = true).assertExists()
        rule.onNodeWithText("请登记监护人用自己的网页账号", substring = true).assertDoesNotExist()
        rule.onNodeWithText("联网刷新，查看确认状态").performClick()
        assertEquals(1, reads)
    }

    @Test
    fun 健康缺项时撤回先说明待传数量和暂停原因() {
        val pending = item("健康信息", "本人", "过期", true).copy(needsHealthUpdate = true)
        val mine = status("a65", true, pending, item("风险告知", "本人", "齐", true))
        safe { Column { ConsentSettingsSection(mine, 2, false, {}, { error("只看说明") }, {}) } }
        rule.onNodeWithText("撤回同意…").performClick()
        rule.onNodeWithText("还有 2 条记录没传。健康信息确认不齐，暂不能补传。", substring = true).assertExists()
        rule.onNodeWithText("会先传上去", substring = true).assertDoesNotExist()
        rule.onNodeWithText("还要用").performClick()
    }

    @Test
    fun firstWithdrawalPromptClosesOnRemoteWithdrawalAndStaysClosedAfterRecovery() {
        val self = status("a65", true, item("健康信息", "本人", "齐", true), item("风险告知", "本人", "齐", true))
        var current by mutableStateOf(self)
        var busy by mutableStateOf(false)
        var submissions = 0
        safe { Column { ConsentSettingsSection(current, 1, busy, {}, { submissions++ }, {}) } }
        rule.onNodeWithText("撤回同意…").performClick()
        rule.onNodeWithText("确定不想用了？").assertIsDisplayed()
        rule.runOnIdle { busy = true }
        rule.onNodeWithText("撤回同意").assertIsNotEnabled()
        rule.onNodeWithText("还要用").assertIsEnabled()
        rule.runOnIdle {
            // 已撤回后仍有本人恢复权限，不能只靠角色变化隐藏弹窗。
            current = self.copy(withdrawRequestedAt = "2026-12-27T02:00:00Z",
                items = self.items.map { it.copy(status = "缺", have = null) })
            busy = false
        }
        rule.onNodeWithText("确定不想用了？").assertDoesNotExist()
        rule.onNodeWithText("撤回同意").assertDoesNotExist()
        rule.onNodeWithText("撤回同意…").assertDoesNotExist()
        rule.onNodeWithText("已经撤回").assertIsDisplayed()
        rule.onNodeWithText("点错了：重新看完、确认").assertIsEnabled()
        shot("设置-另一端已撤回")
        rule.runOnIdle { current = self }
        rule.onNodeWithText("确定不想用了？").assertDoesNotExist()
        rule.onNodeWithText("撤回同意…").performClick()
        rule.onNodeWithText("还要用").performClick()
        assertEquals(0, submissions)
    }

    @Test
    fun firstWithdrawalPromptDoesNotSurviveRoleOrProfileChanges() {
        val self = status("a65", true, item("健康信息", "本人", "齐", true), item("风险告知", "本人", "齐", true))
        var current by mutableStateOf(self)
        safe { Column { ConsentSettingsSection(current, 0, false, {}, { error("旧弹窗不能提交") }, {}) } }
        rule.onNodeWithText("撤回同意…").performClick()
        rule.onNodeWithText("确定不想用了？").assertIsDisplayed()
        rule.runOnIdle { current = self.copy(items = self.items.map { it.copy(canConfirm = false) }) }
        rule.onNodeWithText("确定不想用了？").assertDoesNotExist()
        rule.onNodeWithText("撤回同意…").assertDoesNotExist()
        rule.runOnIdle { current = self }
        rule.onNodeWithText("确定不想用了？").assertDoesNotExist()
        rule.onNodeWithText("撤回同意…").performClick()
        rule.onNodeWithText("确定不想用了？").assertIsDisplayed()
        rule.runOnIdle { current = self.copy(profileId = "p2") }
        rule.onNodeWithText("确定不想用了？").assertDoesNotExist()
        rule.onNodeWithText("撤回同意…").assertIsEnabled()
    }

    @Test
    fun 设置里_确认过的_撤回要再问一句() {
        var withdrawn = 0
        safe { Column { ConsentSettingsSection(status("a65", true, item("健康信息", "本人", "齐", true), item("风险告知", "本人", "齐", true)), 1, false, {}, { withdrawn++ }, {}) } }
        rule.waitForIdle()
        assertEquals(2, rule.onAllNodes(hasText("2026-12-01 · 在网页当面确认")).fetchSemanticsNodes().size)
        shot("设置-撤回")
        rule.onNodeWithText("撤回同意…").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("还有 1 条记录没传", substring = true).assertExists()
        assertEquals(0, withdrawn)
        rule.onNodeWithText("还要用").performClick()
        rule.waitForIdle()
        assertEquals(0, withdrawn)
        rule.onNodeWithText("撤回同意…").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("撤回同意", substring = false).performClick()
        rule.waitForIdle()
        assertEquals(1, withdrawn)
    }

    @Test
    fun 管理员的手机看代管档案_设置里没有撤回() {
        safe { Column { ConsentSettingsSection(status("a65", true, item("健康信息", "本人", "齐", false), item("风险告知", "本人", "齐", false)), 0, false, {}, {}, {}) } }
        rule.waitForIdle()
        rule.onNodeWithText("不想用了").assertDoesNotExist()
    }

}
