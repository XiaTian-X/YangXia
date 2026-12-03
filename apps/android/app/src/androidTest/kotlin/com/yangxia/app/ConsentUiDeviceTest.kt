package com.yangxia.app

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
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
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
        (1..30).map { "- 第 $it 条：**胸痛、胸闷**坐下休息几分钟仍不缓解，马上打 120，不要自己走去医院" } + "这份计划的边界：一般性参考。").joinToString("\n")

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
                busy = false, error = null, message = null, onSelectProfile = {}, onRefresh = {}, onSyncPending = {}, onStartCourse = {}, onOpenSettings = {},
                consentRequired = required, suggestConsent = suggest, onOpenConsent = { opened++ }, onSuggestLater = { suggest = false },
            )
        }
        rule.waitForIdle()
        inside("去看、确认")
        rule.onNodeWithText("去看、确认").performClick()
        assertEquals(1, opened)
        rule.onNodeWithText("第 1 周 · A 日", substring = true).assertDoesNotExist()
        rule.onNodeWithText("这节课读不出来", substring = true).assertDoesNotExist() // 底下的开始按钮（样例课是空的，按钮会写这句）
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
        rule.onNodeWithText("这节课读不出来", substring = true).assertDoesNotExist()
        required = null
        suggest = true
        rule.waitForIdle()
        rule.onNodeWithText("这节课读不出来", substring = true).assertExists() // 没拦：课和按钮都在
        inside("看一遍、确认")
        rule.onNodeWithText("健康信息的说明或接收方有更新", substring = true).assertExists()
        shot("今天页-健康信息更新")
        rule.onNodeWithText("以后再说").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("看一遍、确认").assertDoesNotExist()
    }

    @Test
    fun 请升级_绑定失效_档案没了() {
        var which by mutableStateOf("upgrade")
        var pending by mutableStateOf(2)
        var cleared = 0
        safe {
            when (which) {
                "upgrade" -> UpgradeScreen("2.0", 2, 3, pending, false, null, null, true, { pending = 0 }, {}, {})
                else -> LostScreen(which, listOf("夏奶"), pending, false, { cleared++; pending = 0 }, {})
            }
        }
        rule.waitForIdle()
        listOf("不要先卸载", "还有 2 条练习记录没传", "装好了，再试一次").forEach { inside(it) }
        shot("请升级")
        rule.onNodeWithText("现在传").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("可以放心装新版。").assertExists()
        pending = 2
        which = "bound"
        rule.waitForIdle()
        listOf("这台手机的绑定失效了", "不要了，清掉", "扫码重新绑定").forEach { inside(it) }
        shot("绑定失效")
        rule.onNodeWithText("不要了，清掉").performClick()
        rule.waitForIdle()
        assertEquals("先再问一句", 0, cleared)
        rule.onNodeWithText("先留着").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("不要了，清掉").performClick()
        rule.waitForIdle()
        rule.onNodeWithText("清掉").performClick()
        rule.waitForIdle()
        assertEquals(1, cleared)
        rule.onNodeWithText("已经清掉。").assertExists()
        which = "gone"
        rule.waitForIdle()
        listOf("「夏奶」的档案不在了", "看别的档案").forEach { inside(it) }
        shot("档案没了")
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
        rule.onNodeWithText("还有 1 条练习记录没传", substring = true).assertExists()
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

    /** 档案从账号里消失：它的档案行、课程、没传的记录、"哪几部分练过""看过哪一版"都清掉，别的档案不动。 */
    @Test
    fun 档案没了_本机清干净_别的不动() = runBlocking {
        val repo = YangXiaRepository(ctx)
        // 这条要清本机的缓存：手机上登录着、或者有没传的练习记录，就不跑
        assumeTrue("手机上的应用登录着或有没传的记录，先退出再跑这条", repo.tokenStore.loadCredentials() == null && repo.db.pendingSessionDao().listAll().isEmpty())
        try {
            repo.logout()
            for (id in listOf("keep", "gone")) {
                repo.db.profileDao().upsert(CachedProfileEntity(id, "代号$id", "a18", "18-39岁-居家版", true, false, null, null, "t"))
                repo.db.courseDao().upsertAll(listOf(CachedCourseEntity("c-$id", id, "c", "课", 1, 1, "A", false, "h", "{}", null, "active", null, "t")))
                repo.db.pendingSessionDao().insertIgnore(PendingSessionEntity("k-$id", id, "c-$id", "c", null, "t", "{}", null, null, 0, 1L))
                repo.prefsStore.markPartDone("c-$id", java.time.LocalDate.now().toString())
                repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(id, "R1"))
            }
            assertEquals(listOf("代号gone"), repo.forgetProfilesExcept(listOf("keep"), dropPending = true))
            assertEquals(listOf("keep"), repo.db.profileDao().listAll().map { it.profileId })
            assertTrue(repo.db.courseDao().listByProfile("gone").isEmpty())
            assertEquals(1, repo.db.courseDao().listByProfile("keep").size)
            assertEquals(listOf("k-keep"), repo.db.pendingSessionDao().listAll().map { it.idempotencyKey })
            assertEquals(setOf("c-keep"), repo.prefsStore.donePartsFlow.first().map { it.substringBefore('|') }.toSet())
            assertEquals(setOf("keep|R1"), repo.prefsStore.seenNoticesFlow.first())
            // 登录失效：凭据丢掉、没传的留着，重启以后还知道
            assertEquals(1, repo.db.pendingSessionDao().listAll().size)
            // 一份都不剩
            assertEquals(listOf("代号keep"), repo.forgetProfilesExcept(emptyList(), dropPending = true))
            assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
        } finally {
            repo.logout()
            repo.quickJsProvider.close()
        }
        assertEquals("", repo.prefsStore.lostFlow.first())
        assertEquals(TodayGate.OPEN, ConsentLogic.gate(null))
    }
}
