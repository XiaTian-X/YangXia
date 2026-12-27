package com.yangxia.app

import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.consent.ConsentItemDto
import com.yangxia.app.consent.ConsentHaveDto
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.ConsentNoticeDto
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.consent.MobileConsentResponse
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 从真实今天页进设置。只在独立测试包中运行，所有回应、档案和提交都在本机模拟。 */
@RunWith(AndroidJUnit4::class)
class MenuConsentUiDeviceTest {
    @get:Rule val rule = createEmptyComposeRule()

    private val id = "00000000-0000-4000-8000-000000000013"
    private val profile = """{"id":"$id","code":"夏青","age":"a13","product":"测试版","hasWorkoutCourses":true}"""

    // 第二次提交时训练须知也换版。刻意让两份新版同号，防止按版本号串用阅读记录。
    private fun status(includeMenu: Boolean, changed: Boolean, saved: Boolean): String {
        val training = if (saved) "v2" else "训练旧版"
        val menu = if (changed) "v2" else "菜单旧版"
        val body = if (!changed) "旧菜单正文" else
            (listOf("新菜单正文") + (1..55).map { "测试段落 $it" } + "新菜单末行").joinToString("\n")
        val items = mutableListOf<ConsentItemDto>()
        val notices = mutableListOf<ConsentNoticeDto>()
        for (who in listOf("监护人", "本人")) {
            fun add(kind: String, scope: String, version: String, text: String, done: Boolean) {
                items += ConsentItemDto(kind, who, scope, if (done) "齐" else "缺", version, canConfirm = who == "本人",
                    have = if (done) ConsentHaveDto(version, "2026-11-02", if (who == "本人") "手机" else "网页") else null)
                notices += ConsentNoticeDto(kind, who, scope, version, if (who == "本人") text else "监护人专用$scope$kind")
            }
            add("健康信息", "训练", "H2", "健康信息正文", true)
            add("风险告知", "训练", training, "训练正文$training", true)
            if (includeMenu) add("风险告知", "菜单", menu, body, saved && who == "本人")
        }
        val status = ConsentStatusDto(id, "a13", managed = false, items = items, notices = notices)
        return Json.encodeToString(MobileConsentResponse.serializer(), MobileConsentResponse(status = status))
    }

    private fun await(text: String) {
        // 冷启动时 Activity 已恢复，但 Compose 的第一棵语义树可能还没挂上。
        rule.waitUntil("等待界面显示「$text」", timeoutMillis = 10_000) {
            rule.onAllNodes(hasText(text)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
    }

    @Test
    fun settingsRetryReloadsOnlyThisProfilesConsentAndRestoresTheWithdrawalEntry() =
        settingsWithdrawal(remoteWithdrawal = false)

    @Test
    fun settingsRefreshDismissesOpenWithdrawalPromptWithoutSendingAnotherRequest() =
        settingsWithdrawal(remoteWithdrawal = true)

    private fun settingsWithdrawal(remoteWithdrawal: Boolean) = runBlocking {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(ctx.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(ctx)
        var ready = false
        var server: ConsentFlowDeviceTest.FakeServer? = null
        try {
            assumeTrue(repo.isEmptyFixture())
            ready = true
            val reads = java.util.concurrent.atomic.AtomicInteger()
            val withdrawn = java.util.concurrent.atomic.AtomicBoolean()
            val original = Json.decodeFromString(MobileConsentResponse.serializer(), status(false, false, false)).status
            val latest = original.copy(withdrawRequestedAt = "2026-12-27T02:00:00Z",
                items = original.items.map { it.copy(status = "缺", have = null) })
            val srv = ConsentFlowDeviceTest.FakeServer { r ->
                when (r.path) {
                    "/api/mobile/profiles" -> 200 to """{"profiles":[$profile]}"""
                    "/api/mobile/today" -> {
                        val required = if (withdrawn.get()) Json.encodeToString(ConsentStatusDto.serializer(), latest) else "null"
                        200 to """{"profile":$profile,"supported":true,"activeCourses":[],"invalidatedCourses":[],"consentRequired":$required}"""
                    }
                    "/api/mobile/consents" -> {
                        val settings = "includeMenu=1" in r.query.split('&')
                        if (withdrawn.get()) 200 to Json.encodeToString(MobileConsentResponse.serializer(), MobileConsentResponse(true, latest))
                        else if (settings && reads.incrementAndGet() == 1) 503 to """{"code":"BUSY"}"""
                        else 200 to status(settings, changed = false, saved = false)
                    }
                    else -> 200 to """{"ok":true}"""
                }
            }
            server = srv
            repo.tokenStore.saveCredentials(AuthCredentials(srv.url, "test", "mobile_account", null, null, "test").verified(id))
            repo.prefsStore.setActiveProfileId(id)
            repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(id, "训练旧版"))
            repo.prefsStore.finishReminderSetup()
            ActivityScenario.launch(MainActivity::class.java).use { host ->
                await("夏青")
                await("刷新")
                rule.onNodeWithText("设置").performClick()
                await("重新加载确认状态")
                rule.onNodeWithText("没能加载确认与撤回设置").assertIsDisplayed()
                rule.onNodeWithText("撤回同意…").assertDoesNotExist()
                rule.onNodeWithText("重新加载确认状态").assertIsDisplayed().performClick()
                await("不想用了")
                rule.onNodeWithText("重新加载确认状态").assertDoesNotExist()
                rule.onNodeWithText("已加载确认状态。要撤回同意，请往下找「不想用了」。").assertIsDisplayed()
                rule.onNodeWithText("撤回同意…").performScrollTo().performClick()
                await("确定不想用了？")
                if (remoteWithdrawal) {
                    withdrawn.set(true)
                    lateinit var vm: AppViewModel
                    host.onActivity {
                        vm = ViewModelProvider(it)[AppViewModel::class.java]
                        vm.reconnect()
                    }
                    rule.waitUntil("设置收到另一端的撤回", 10_000) {
                        vm.settingsConsent.value?.withdrawRequestedAt == latest.withdrawRequestedAt && !vm.busy.value
                    }
                    rule.onNodeWithText("确定不想用了？").assertDoesNotExist()
                    rule.onNodeWithText("还要用").assertDoesNotExist()
                    rule.onNodeWithText("撤回同意…").assertDoesNotExist()
                    rule.onNodeWithText("已经撤回").performScrollTo().assertIsDisplayed()
                    rule.onNodeWithText("点错了：重新看完、确认").assertIsEnabled()
                    assertEquals(AppScreen.SETTINGS, vm.screen.value)
                } else rule.onNodeWithText("还要用").performClick()
                assertEquals(2, reads.get())
                assertFalse(srv.log.any { r -> r.path == "/api/mobile/withdraw" ||
                    r.path == "/api/mobile/consents" && r.method != "GET" })
            }
        } finally {
            try { if (ready) repo.clearFixture() } finally { server?.close(); repo.quickJsProvider.close() }
        }
    }

    @Test
    fun 独立青少年菜单_返回不提交_换版重看_确认后可重读且仍要看新版训练() = runBlocking {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue("只在独立测试包运行", ctx.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(ctx)
        var ready = false
        var server: ConsentFlowDeviceTest.FakeServer? = null
        try {
            assumeTrue("测试包应为空", repo.isEmptyFixture())
            ready = true
            repo.logout()
            // 模拟服务端。首次提交旧版时换版，只有新版的本人菜单提交才能成功。
            val changed = java.util.concurrent.atomic.AtomicBoolean()
            val saved = java.util.concurrent.atomic.AtomicBoolean()
            fun expected(version: String) = Json.parseToJsonElement(
                """{"profileId":"$id","kind":"风险告知","scope":"菜单","seenVersion":"$version"}""",
            )
            val srv = ConsentFlowDeviceTest.FakeServer { r ->
                when {
                    r.path == "/api/mobile/profiles" -> 200 to """{"profiles":[$profile]}"""
                    r.path == "/api/mobile/today" -> 200 to """{"profile":$profile,"supported":true,"activeCourses":[],"invalidatedCourses":[]}"""
                    r.path != "/api/mobile/consents" -> 200 to """{"ok":true}"""
                    r.method == "GET" -> 200 to status("includeMenu=1" in r.query.split('&'), changed.get(), saved.get())
                    Json.parseToJsonElement(r.body) == expected("菜单旧版") -> {
                        changed.set(true)
                        409 to """{"ok":false,"code":"CONSENT_CHANGED","message":"须知已更新"}"""
                    }
                    changed.get() && Json.parseToJsonElement(r.body) == expected("v2") -> {
                        saved.set(true)
                        201 to status(includeMenu = true, changed = true, saved = true)
                    }
                    else -> 400 to """{"ok":false,"code":"BAD_REQUEST","message":"不是本人菜单请求"}"""
                }
            }
            server = srv
            fun posts() = srv.log.filter { it.path == "/api/mobile/consents" && it.method == "POST" }
                .map { Json.parseToJsonElement(it.body) }
            repo.tokenStore.saveCredentials(AuthCredentials(srv.url, "test", "mobile_account", null, null, "test").verified(id))
            repo.prefsStore.setActiveProfileId(id)
            val seen = setOf(ConsentLogic.seenKey(id, "训练旧版"))
            repo.prefsStore.markNoticeSeen(seen.single())
            repo.prefsStore.finishReminderSetup()

            ActivityScenario.launch(MainActivity::class.java).use { activity ->
                await("夏青")
                await("刷新")
                rule.onNodeWithText("设置").performClick()
                await("看菜单须知")
                rule.onNodeWithText("通知、闹钟与省电设置").performScrollTo().performClick()
                await("跟练提醒")
                rule.onNodeWithText("继续使用").performClick()
                rule.onNodeWithText("看菜单须知").performScrollTo()
                rule.onNodeWithText("本人 · 还没确认").assertExists()
                rule.onNodeWithText("监护人 · 请在网页上确认").assertExists()
                assertTrue(id in repo.prefsStore.lookOkFlow.first())
                rule.onNodeWithText("看菜单须知").performScrollTo().performClick()
                rule.onNodeWithText("夏青 · 排菜单时用").assertExists()
                rule.onNodeWithText("旧菜单正文").assertExists()
                rule.onNodeWithText("监护人专用", substring = true).assertDoesNotExist()
                rule.onNodeWithText("训练正文", substring = true).assertDoesNotExist()
                rule.onNodeWithTag("consent-check").performClick()
                rule.onNodeWithTag("consent-ok").assertIsEnabled()
                activity.onActivity { it.onBackPressedDispatcher.onBackPressed() }
                rule.onNodeWithText("看菜单须知").performScrollTo().performClick()
                rule.onNodeWithTag("consent-check").assertIsOff()
                rule.onNodeWithText("以后再看").performClick()
                rule.onNodeWithText("本人 · 还没确认").assertExists()
                assertTrue(posts().isEmpty())

                rule.onNodeWithText("看菜单须知").performScrollTo().performClick()
                rule.onNodeWithTag("consent-check").performClick()
                rule.onNodeWithTag("consent-ok").performClick()
                await("告知刚刚变了，请重新看一遍再确认")
                rule.onNodeWithText("新菜单正文").assertExists()
                rule.onNodeWithText("旧菜单正文").assertDoesNotExist()
                rule.onNodeWithText("往下看完，才能勾").assertExists()
                rule.onNodeWithTag("consent-check").assertIsOff().assertIsNotEnabled()
                rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
                assertEquals(listOf(expected("菜单旧版")), posts())
                rule.onNodeWithText("新菜单末行").performScrollTo()
                await("记成：本人 · 手机")
                rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
                rule.onNodeWithTag("consent-check").performClick()
                rule.onNodeWithTag("consent-ok").assertIsEnabled().performClick()

                await("已记下你对菜单安全须知的确认")
                rule.onNodeWithText("本人 · 已确认").assertExists()
                rule.onNodeWithText("监护人 · 请在网页上确认").assertExists()
                rule.onNodeWithText("再看一遍菜单须知").performScrollTo().performClick()
                rule.onNodeWithText("菜单的安全须知").assertExists()
                rule.onNodeWithText("新菜单正文").assertExists()
                rule.onNodeWithTag("consent-check").assertDoesNotExist()
                rule.onNodeWithTag("consent-ok").assertDoesNotExist()
                rule.onNodeWithText("返回").performClick()
                rule.onNodeWithText("再看一遍全文").performScrollTo().performClick()
                rule.onNodeWithText("健康信息正文").assertExists()
                rule.onNodeWithText("看下一条").performClick()
                rule.onNodeWithText("训练正文v2").assertExists()
                rule.onNodeWithText("新菜单正文").assertDoesNotExist()
                rule.onNodeWithText("返回").performClick()
                assertEquals(listOf(expected("菜单旧版"), expected("v2")), posts())
                assertEquals(seen, repo.prefsStore.seenNoticesFlow.first())
                assertFalse(id in repo.prefsStore.lookOkFlow.first())

                // 菜单确认、设置里的只读重看都不能免去这台手机的训练首次阅读。
                rule.onNodeWithText("返回").performScrollTo().performClick()
                rule.onNodeWithText("刷新").performClick()
                await("夏青 · 练之前先看完")
                rule.onNodeWithText("训练正文v2").assertExists()
                rule.onNodeWithTag("consent-check").assertIsOff()
                rule.onNodeWithTag("consent-ok").assertIsNotEnabled()
                assertEquals(2, posts().size)
            }
        } finally {
            try {
                if (ready) repo.clearFixture()
            } finally {
                server?.close()
                repo.quickJsProvider.close()
            }
        }
    }

    @Test
    fun 换版只签本人_版本冲突清空勾选_下一条交给监护人() = runBlocking {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue("只在独立测试包运行", ctx.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(ctx)
        var ready = false
        var server: ConsentFlowDeviceTest.FakeServer? = null
        try {
            assumeTrue("测试包应为空", repo.isEmptyFixture())
            ready = true
            repo.logout()
            val revision = java.util.concurrent.atomic.AtomicInteger(1)
            val base = """"profileId":"$id","products":["新成品"]"""
            val srv = ConsentFlowDeviceTest.FakeServer { r ->
                val v = revision.get()
                when {
                    r.path == "/api/mobile/profiles" -> 200 to """{"profiles":[$profile]}"""
                    r.path == "/api/mobile/today" -> 200 to """{"profile":$profile,"supported":true,"activeCourses":[],"invalidatedCourses":[]}"""
                    r.path == "/api/mobile/consents" -> 200 to status(false, false, false)
                    r.path != "/api/mobile/change-notice" -> 200 to """{"ok":true}"""
                    r.method == "GET" && !r.query.contains("product=") -> 200 to """{$base,"version":$v}"""
                    r.method == "GET" -> 200 to """{$base,"version":$v,"product":"新成品","age":"a13",
                        "need":{"kind":"健康信息","by":"本人","canConfirm":true,
                        "notice":{"kind":"健康信息","audience":"本人","scope":"训练","version":"H$v","text":"换版正文$v"}}}"""
                    Json.parseToJsonElement(r.body) != Json.parseToJsonElement(
                        """{"profileId":"$id","product":"新成品","expectedVersion":$v,"kind":"健康信息","seenVersion":"H$v"}""",
                    ) -> 400 to """{"code":"BAD_REQUEST","message":"换版请求不符"}"""
                    revision.getAndIncrement() == 1 -> 409 to """{"code":"CONSENT_CHANGED","message":"换版告知已更新"}"""
                    else -> 200 to """{$base,"version":3,"product":"新成品","age":"a13",
                        "need":{"kind":"风险告知","by":"监护人","canConfirm":false}}"""
                }
            }
            server = srv
            repo.tokenStore.saveCredentials(AuthCredentials(srv.url, "test", "mobile_account", null, null, "test").verified(id))
            repo.prefsStore.setActiveProfileId(id)
            val seen = ConsentLogic.seenKey(id, "训练旧版")
            repo.prefsStore.markNoticeSeen(seen)
            repo.prefsStore.finishReminderSetup()
            ActivityScenario.launch(MainActivity::class.java).use {
                await("刷新")
                rule.onNodeWithText("设置").performClick()
                for (version in 1..2) {
                    await("换场地或年龄段的告知")
                    rule.onNodeWithText("换场地或年龄段的告知").performScrollTo().performClick()
                    await("新成品")
                    rule.onNodeWithText("新成品").performClick()
                    await("换版正文$version")
                    rule.onNodeWithTag("consent-check").assertIsOff().assertIsEnabled().performClick()
                    rule.onNodeWithTag("consent-ok").performClick()
                    await(if (version == 1) "换版告知已更新" else "请监护人自己在网页确认，再回来查看。")
                    rule.onNodeWithTag("consent-ok").assertDoesNotExist()
                    rule.onNodeWithText("返回设置").performClick()
                }
                assertEquals(3, revision.get())
                assertEquals(setOf(seen), repo.prefsStore.seenNoticesFlow.first())
            }
        } finally {
            try {
                if (ready) repo.clearFixture()
            } finally {
                server?.close()
                repo.quickJsProvider.close()
            }
        }
    }
}
