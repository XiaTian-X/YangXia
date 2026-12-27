package com.yangxia.app

import android.os.Process
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.*
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.storage.*
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/** 空隔离包运行两遍，分别传 -e collectionRestart prepare 和 verify，中间关闭进程与模拟服务。 */
@RunWith(AndroidJUnit4::class)
class CollectionRestartDeviceTest {
    @get:Rule val rule = createEmptyComposeRule()

    @Test fun refusedUploadThenOfflineRestartHidesBothQueues() = restart(false)
    @Test fun unresolvedWithdrawalKeepsBothQueuesAfterRestart() = restart(true)

    private fun restart(withdrawal: Boolean) = runBlocking {
        val phase = InstrumentationRegistry.getArguments().getString(if (withdrawal) "withdrawalRestart" else "collectionRestart")
        assumeTrue(phase != null)
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        check(ctx.packageName.startsWith("com.yangxia.app.") && phase in listOf("prepare","verify"))
        val repo = YangXiaRepository(ctx)
        val id = "00000000-0000-4000-8000-0000000000f6"
        var owner: String? = null
        var retain = false
        try {
            if (phase == "prepare") {
                check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered)
                val srv = ConsentFlowDeviceTest.FakeServer { req ->
                    when (req.path) {
                        "/api/mobile/profiles" -> directory(id)
                        "/api/mobile/withdraw" -> 200 to "<html>unavailable</html>"
                        "/api/mobile/consents" -> 503 to """{"code":"BUSY"}"""
                        "/api/mobile/day-events" -> 409 to """{"code":"CONSENT_REQUIRED","message":"需核对健康信息","details":{"gaps":[{"kind":"健康信息","by":"本人","scope":"训练","status":"过期"}]}}"""
                        else -> error("只应发送第一条待传")
                    }
                }
                try {
                    srv.identity.bound = id
                    val login = AuthCredentials(srv.url, "hold-" + Process.myPid(), "mobile_bound",
                        id, "样例", null).verified(id)
                    val key = login.owner(id)
                    owner = key
                    repo.tokenStore.saveCredentials(login)
                    repo.prefsStore.setActiveProfileId(id)
                    repo.prefsStore.finishReminderSetup()
                    repo.db.profileDao().upsert(CachedProfileEntity(id,"样例","a18","样例",true,false,null,null,"t"))
                    val e = DayEvent("2026-11-02", Symptoms(pain = true), id = "held-event", decision = "今天不练")
                    repo.db.dayDao().add(PendingDay(e.id, id, key, e.wire().toString(), 1L, true))
                    repo.db.pendingSessionDao().insertIgnore(PendingSessionEntity("held-session", id, "row", "c", "hash",
                        Instant.now().toString(), "{}", null, null, 0, 2L, key, "opening", false))
                    assertEquals(0, repo.flushPendingSessions().syncedCount)
                    assertEquals(1, srv.log.count { it.method == "POST" })
                    assertEquals(LocalCollection.HEALTH, repo.prefsStore.collectionLimits.first().forOwner(id, key))
                    if (withdrawal) {
                        val unsubmitted = checkNotNull(repo.withdraw(id))
                        assertEquals(2, unsubmitted.count)
                        assertTrue(runCatching { repo.withdraw(id, unsubmitted) }.isFailure)
                        assertEquals(1, srv.log.count { it.path == "/api/mobile/withdraw" })
                        assertEquals(1, srv.log.count { it.path == "/api/mobile/day-events" })
                        assertEquals(0, srv.log.count { it.path == "/api/mobile/sessions" })
                        assertEquals(LocalCollection.WITHDRAWAL_PENDING, repo.prefsStore.collectionLimits.first().forOwner(id,key))
                    }
                    retain = true
                } finally { srv.close() }
                return@runBlocking
            }
            val login = checkNotNull(repo.tokenStore.loadCredentials())
            // 合成服务的 /auth/me 不返回声音会话号。按补传实际使用的实例、本人和授权核对。
            check(login.sessionKind == "mobile_bound" && login.boundProfileId == id)
            check(login.serverUrl.matches(Regex("http://127[.]0[.]0[.]1:[0-9]+")) && login.token.matches(Regex("hold-[0-9]+")))
            val identity = checkNotNull(login.identity)
            check(identity.instanceId == "fixture" && identity.principalId == id)
            check(login.grants == mapOf(id to "grant-$id"))
            val key = login.owner(id)
            val pending = repo.db.pendingSessionDao().listAll().single()
            check(pending.idempotencyKey == "held-session" && pending.profileId == id && pending.owner == key)
            check(repo.db.dayDao().list(key).single().id == "held-event")
            owner = key
            assertNotEquals("hold-" + Process.myPid(), login.token)
            assertEquals(withdrawal, repo.prefsStore.withdrawalPending(id, key))
            val title = if (withdrawal) "撤回结果待核对" else "先核对健康信息"
            val message = if (withdrawal) "待传原件仍保留" else "原记录留在本机"
            ActivityScenario.launch(MainActivity::class.java).use {
                rule.waitUntil(timeoutMillis = 15_000) {
                    rule.onAllNodes(hasText(title)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty() &&
                        rule.onAllNodes(hasText(message, substring = true)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty() &&
                        rule.onAllNodes(hasText("若现在突发", substring = true)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
                }
                rule.onNodeWithText("若现在突发", substring = true).assertIsDisplayed()
                rule.onNodeWithText(message, substring = true).assertExists()
                rule.onNodeWithText("已经撤回同意", substring = true).assertDoesNotExist()
                rule.onNodeWithText("立即同步").assertDoesNotExist()
                rule.onNodeWithText("联网后核对").assertDoesNotExist()
                rule.onNodeWithText("2026-11-02", substring = true).assertDoesNotExist()
                rule.onNodeWithText("条练习", substring = true).assertDoesNotExist()
                rule.onNodeWithText("刷新").assertExists()
                rule.onNodeWithTag("day-start").assertDoesNotExist()
            }
            assertEquals("held-session", repo.db.pendingSessionDao().listAll().single().idempotencyKey)
            assertEquals("held-event", repo.db.dayDao().list(key).single().id)
        } finally {
            if (!retain) owner?.let {
                repo.prefsStore.setWithdrawalPending(id, it, false)
                repo.prefsStore.holdCollection(id, it, false)
                repo.clearFixture()
            }
            repo.quickJsProvider.close()
        }
    }
}
