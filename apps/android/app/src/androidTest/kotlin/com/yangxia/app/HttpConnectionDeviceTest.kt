package com.yangxia.app

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.ConsentFlowDeviceTest.FakeServer
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.owner
import com.yangxia.app.network.HttpApprovalRequired
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 未预先批准的回环服务。只在没有旧授权或个人记录的独立包内操作。 */
@RunWith(AndroidJUnit4::class)
class HttpConnectionDeviceTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var repo: YangXiaRepository
    private lateinit var server: FakeServer
    @Volatile private var directoryUnavailable = false
    private val id = "00000000-0000-4000-8000-00000000000a"
    private val code = "a".repeat(32)
    private val scan get() = """{"type":"yangxia_pair","serverUrl":"${server.url}/","code":"$code"}"""

    @Before fun setUp() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(app.packageName != "com.yangxia.app")
        val target = YangXiaRepository(app)
        assumeTrue(target.isEmptyFixture())
        repo = target
        check(repo.httpTrust.forget())
        runBlocking { repo.prefsStore.finishReminderSetup() }
        server = FakeServer(approveHttp = false) { req ->
            if (req.path == "/api/mobile/profiles" && !directoryUnavailable) directory(id)
            else 503 to """{"code":"BUSY","message":"稍后再试"}"""
        }
    }

    @After fun tearDown() {
        if (::server.isInitialized) server.close()
        if (::repo.isInitialized) {
            runBlocking { repo.clearFixture() }
            repo.quickJsProvider.close()
        }
    }

    private fun screen(host: ActivityScenario<MainActivity>, expected: AppScreen): AppViewModel {
        lateinit var vm: AppViewModel
        host.onActivity { vm = ViewModelProvider(it)[AppViewModel::class.java] }
        rule.waitUntil(10_000) { vm.screen.value == expected && !vm.busy.value }
        return vm
    }

    private fun click(tag: String) {
        rule.waitUntil(10_000) {
            rule.onAllNodes(hasTestTag(tag)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        val node = rule.onNodeWithTag(tag)
        if (tag == "http-review" || tag == "http-forget") node.performScrollTo()
        node.assertIsEnabled().performClick()
    }

    @Test fun scanAndRecreationRequireExplicitAddressThenOneManualRedemption() {
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            val v = screen(host, AppScreen.CONNECT)
            host.onActivity { assertTrue(v.beginScan()) }
            host.recreate()
            assertSame(v, screen(host, AppScreen.CONNECT))
            host.onActivity { v.finishScan(scan); v.finishScan(scan) }
            rule.onNodeWithTag("http-address").assertTextEquals(server.url)
            assertTrue(server.log.isEmpty())
            click("http-cancel")
            host.onActivity {
                assertTrue(v.connection.code.isEmpty())
                assertTrue(v.beginScan())
                v.finishScan(scan)
            }
            host.recreate()
            click("http-confirm")
            rule.waitUntil(10_000) { v.httpReview.value == null && repo.httpTrust.state.value.allows(server.url) }
            assertTrue(server.log.isEmpty())
            rule.onNodeWithText("绑定此档案设备").performScrollTo().assertIsEnabled().performClick()
            rule.waitUntil(10_000) { server.log.isNotEmpty() && !v.busy.value }
            assertEquals(listOf("/api/auth/pair"), server.log.map { it.path })
            // 同址扫码可自动绑定，重复回报不能再兑换。
            host.onActivity { assertTrue(v.beginScan()); v.finishScan(scan); v.finishScan(scan) }
            rule.waitUntil(10_000) { server.log.size >= 2 && !v.busy.value }
            assertEquals(listOf("/api/auth/pair", "/api/auth/pair"), server.log.map { it.path })
            click("http-forget")
            click("http-confirm")
            rule.waitUntil(10_000) { !repo.httpTrust.state.value.remembered }
            host.onActivity {
                v.loginWithPassword(server.url, "fixture", "sample")
                assertNotNull(v.httpReview.value)
            }
            click("http-cancel")
            assertEquals(2, server.log.size)
        }
    }

    private suspend fun seed(): AuthCredentials {
        val login = AuthCredentials(server.url, "local-fixture", "mobile_account", null, null, "a").verified(id)
        repo.tokenStore.saveCredentials(login)
        repo.prefsStore.setActiveProfileId(id)
        repo.prefsStore.setLookOk(id, true)
        repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "样例", true, false, null, null, "t"))
        repo.db.dayDao().store(dayFixture(id, "a18", login.owner(id)).cache)
        return login
    }

    @Test fun previousHttpLoginCanRemainOfflineAndForgetWithoutSendingLogout() = runBlocking {
        val login = seed()
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            val v = screen(host, AppScreen.TODAY)
            click("http-cancel")
            host.onActivity { v.reconnect() }
            screen(host, AppScreen.TODAY)
            assertTrue(server.log.isEmpty())
            assertEquals(login.owner(id), repo.requireDay(id).cache.owner)
            host.onActivity { v.openSettings() }
            click("http-review")
            click("http-confirm")
            rule.waitUntil(10_000) { server.log.isNotEmpty() && !v.busy.value && v.httpReview.value == null }
            assertTrue(server.log.any { it.path == "/api/auth/me" })
            click("http-forget")
            click("http-confirm")
            rule.waitUntil(10_000) { !repo.httpTrust.state.value.remembered && v.httpReview.value == null }
            val before = server.log.size
            assertTrue(runCatching { repo.api.health(server.url) }.exceptionOrNull() is HttpApprovalRequired)
            host.onActivity { v.logout() }
            screen(host, AppScreen.CONNECT)
            assertEquals(before, server.log.size)
            assertTrue(v.message.value.orEmpty().contains("服务端注销未确认"))
        }
    }

    @Test fun invalidOldAddressIsNeverShownOrSent() = runBlocking {
        val old = seed().copy(serverUrl = server.url + "/?key=invalid-fixture")
        repo.tokenStore.saveCredentials(old)
        repo.tokenStore.beginAccessChange()
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            val vm = screen(host, AppScreen.LOST)
            assertTrue(vm.error.value.orEmpty().contains("地址格式无效"))
            rule.onNodeWithText("invalid-fixture", substring = true).assertDoesNotExist()
            assertNull(vm.httpReview.value)
            assertTrue(repo.tokenStore.needsVerification())
            assertTrue(server.log.isEmpty())
        }
    }

    private fun pending(login: AuthCredentials) =
        PendingSessionEntity("key",id,"record","course",null,"2026-01-01T00:00:00Z",
            """{"symptoms":{}}""",null,null,0,1L,owner = login.owner(id))

    @Test fun failedVerificationAllowsForgettingHttpWithoutGivingUpTheLogin() = runBlocking {
        directoryUnavailable = true
        val login = seed()
        val item = pending(login)
        repo.db.pendingSessionDao().insertIgnore(item)
        repo.tokenStore.beginAccessChange()
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            val v = screen(host, AppScreen.LOST)
            click("http-confirm")
            rule.waitUntil(10_000) { server.log.any { it.path == "/api/mobile/profiles" } && !v.busy.value }
            assertTrue(repo.httpTrust.state.value.allows(server.url))
            assertEquals("upgrade", v.lostKind.value)
            val beforeForget = server.log.size
            click("http-forget")
            click("http-confirm")
            rule.waitUntil(10_000) { !repo.httpTrust.state.value.remembered && v.httpReview.value == null }
            assertTrue(repo.tokenStore.loadCredentials() == login)
            assertTrue(repo.tokenStore.needsVerification())
            assertNull(v.creds.value)
            assertEquals(beforeForget, server.log.size)
        }
        // 新建 ViewModel 和仓库，核对重新打开、重试、退出均不能再使用旧许可。
        val before = server.log.size
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            val v = screen(host, AppScreen.LOST)
            click("http-cancel")
            host.onActivity { v.leaveLost() }
            click("http-cancel")
            assertTrue(repo.tokenStore.needsVerification())
            assertTrue(runCatching { repo.requireDay(id) }.isFailure)
            host.onActivity { v.logout() }
            screen(host, AppScreen.CONNECT)
        }
        assertEquals(before, server.log.size)
        assertTrue(repo.db.pendingSessionDao().listAll().single() == item)
    }

    @Test fun unapprovedLegacyAccessStaysLockedAcrossReopenAndNeedsFreshVerification() = runBlocking {
        val login = seed()
        repo.tokenStore.beginAccessChange()
        val item = pending(login)
        repo.db.pendingSessionDao().insertIgnore(item)
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            val v = screen(host, AppScreen.LOST)
            click("http-cancel")
            host.recreate()
            assertEquals("upgrade", screen(host, AppScreen.LOST).lostKind.value)
            assertNull(v.creds.value)
            assertTrue(repo.tokenStore.needsVerification())
            assertTrue(runCatching { repo.requireDay(id) }.isFailure)
            assertTrue(repo.db.pendingSessionDao().listAll().single() == item)
            host.onActivity { v.leaveLost() }
            click("http-cancel")
            assertTrue(server.log.isEmpty())
        }
    }
}
