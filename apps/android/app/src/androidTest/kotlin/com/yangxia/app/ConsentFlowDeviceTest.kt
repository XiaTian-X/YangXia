package com.yangxia.app

import android.app.Application
import androidx.lifecycle.viewModelScope
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.SaveResult
import com.yangxia.app.day.*
import com.yangxia.app.security.legacyOwner
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.CredentialState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedInputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/**
 * 安全与适配 S1d 流程核对（K60，接一个本机假服务端）：没传上的练习记录什么情况都不悄悄丢、不送给别人；
 * 登录失效不管哪个请求碰上都锁，别的服务回的 401 不锁；撤回以后刷新不成也不能练；第一次练之前没看安全须知不能练；
 * 换了服务商只停助手。手机上的应用登录着、或有没传的记录时不跑。
 */
@RunWith(AndroidJUnit4::class)
class ConsentFlowDeviceTest {

    internal class Req(val method: String, val path: String, val body: String, val client: String?, val query: String, val grant: String? = null)

    /** 只够测试用的 HTTP 服务端。 */
    internal class FakeServer(approveHttp: Boolean = true, val handle: (Req) -> Pair<Int, String>) {
        val identity = FixtureIdentity()
        val log = CopyOnWriteArrayList<Req>()
        private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        val url = "http://127.0.0.1:${socket.localPort}"

        init {
            if (approveHttp) approveFixtureServer(url)
            thread(isDaemon = true) {
                while (!socket.isClosed) {
                    val s = runCatching { socket.accept() }.getOrNull() ?: break
                    thread(isDaemon = true) { runCatching { s.use { serve(it) } } }
                }
            }
        }

        private fun serve(s: java.net.Socket) {
            val input = BufferedInputStream(s.getInputStream())
            fun line(): String {
                val sb = StringBuilder()
                while (true) {
                    val c = input.read()
                    if (c < 0 || c == '\n'.code) break
                    if (c != '\r'.code) sb.append(c.toChar())
                }
                return sb.toString()
            }
            val first = line().split(" ")
            if (first.size < 2) return
            val headers = mutableMapOf<String, String>()
            while (true) {
                val h = line()
                if (h.isEmpty()) break
                headers[h.substringBefore(":").trim().lowercase()] = h.substringAfter(":").trim()
            }
            val n = headers["content-length"]?.toInt() ?: 0
            val buf = ByteArray(n)
            var at = 0
            while (at < n) {
                val r = input.read(buf, at, n - at)
                if (r < 0) break
                at += r
            }
            val req = Req(first[0], first[1].substringBefore("?"), String(buf), headers["x-yangxia-client"], first[1].substringAfter("?", ""), headers["x-yangxia-grant"])
            check(headers["x-yangxia-identity"] == "1")
            if (req.path == "/api/mobile/today")
                check(headers["x-yangxia-course"] == "4" && headers["x-yangxia-teen-safety"] == "1")
            log += req
            val (code, body) = if (req.path == "/api/auth/me") identity.me() else identity.decorate(req, handle(req))
            val bytes = body.toByteArray()
            s.getOutputStream().apply {
                write("HTTP/1.1 $code X\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
                write(bytes)
                flush()
            }
        }

        fun close() = socket.close()
    }

    private val inst = InstrumentationRegistry.getInstrumentation()
    private val app = inst.targetContext.applicationContext as Application
    private lateinit var repo: YangXiaRepository
    private var server: FakeServer? = null
    private var vm: AppViewModel? = null
    /** 手机上没在用才动本机数据：@Before 假设不过，@After 照样会跑。 */
    private var ready = false

    private val idA = "00000000-0000-4000-8000-00000000000a"
    private val idB = "00000000-0000-4000-8000-00000000000b"

    @Before
    fun setUp(): Unit = runBlocking {
        assumeTrue(app.packageName != "com.yangxia.app")
        repo = YangXiaRepository(app)
        assumeTrue("请使用没有登录和待传记录的隔离测试包", repo.isEmptyFixture())
        ready = true
        repo.logout()
    }

    @After
    fun tearDown() {
        if (!::repo.isInitialized) return
        vm?.let { v ->
            onMain { v.viewModelScope.cancel() }
            v.repo.quickJsProvider.close()
        }
        runBlocking {
            if (ready) runCatching {
                repo.clearFixture()
            }
            repo.quickJsProvider.close()
        }
        server?.close()
    }

    // ---------- 样例 ----------

    private fun ok(body: String = """{"ok":true}""") = 200 to body
    private fun err(code: Int, c: String) = code to """{"ok":false,"code":"$c","message":"出错了"}"""
    private val item = { kind: String, st: String, can: Boolean -> """{"kind":"$kind","by":"本人","scope":"训练","status":"$st","version":"v-$kind","canConfirm":$can,"needInPerson":false}""" }
    private fun status(id: String, vararg items: String, withdrawn: String? = null) =
        """{"profileId":"$id","age":"a65","managed":true,"withdrawRequestedAt":${withdrawn?.let { "\"$it\"" }},"items":[${items.joinToString(",")}],"notices":[{"kind":"健康信息","audience":"本人","scope":"训练","version":"v-健康信息","text":"健康"},{"kind":"风险告知","audience":"本人","scope":"训练","version":"v-风险告知","text":"须知"}]}"""

    private fun consents(id: String, blocked: Boolean, vararg items: String) = ok("""{"blocked":$blocked,"status":${status(id, *items)}}""")
    private fun today(id: String, required: String? = null, suggested: String? = null) =
        ok("""{"profile":{"id":"$id","code":"夏老","age":"a65","product":"65岁以上-椅子辅助版"},"supported":true,"activeCourses":[],"invalidatedCourses":[],"consentRequired":$required,"consentSuggested":$suggested}""")
    private fun list(vararg ids: String) = ok("""{"profiles":[${ids.joinToString(",") { """{"id":"$it","code":"档案","age":"a65","product":"65岁以上-椅子辅助版","version":1,"playback":{}}""" }}]}""")
    private val done = item("健康信息", "齐", true) to item("风险告知", "齐", true)

    private fun start(handle: (Req) -> Pair<Int, String>): FakeServer = FakeServer(handle = handle).also { server = it }

    /** 正常的服务端：账号看得到 ids；确认都齐；交记录照收。 */
    private fun normal(r: Req, vararg ids: String): Pair<Int, String> = when {
        r.path.startsWith("/api/auth/login") -> ok("""{"ok":true,"token":"t-${System.nanoTime()}"}""")
        r.path.startsWith("/api/auth/pair") -> ok("""{"ok":true,"token":"t-${System.nanoTime()}","profileId":"${ids.first()}","profileCode":"夏老"}""")
        r.path == "/api/mobile/profiles" -> list(*ids)
        r.path == "/api/mobile/today" -> today(ids.firstOrNull() ?: idA)
        r.path == "/api/mobile/consents" -> consents(ids.firstOrNull() ?: idA, false, done.first, done.second)
        r.path == "/api/mobile/sessions" -> 201 to """{"ok":true,"status":"created"}"""
        else -> ok()
    }

    private val seeded = mutableSetOf<String>()
    private suspend fun seed(id: String, pending: Int = 1, owner: String =
        repo.tokenStore.loadCredentials()?.takeIf { id in it.grants }?.owner(id)
            ?: AuthCredentials("", "", "mobile_account", null, null, "a").verified(id).owner(id)) {
        seeded += id
        repo.db.profileDao().upsert(CachedProfileEntity(id, "夏老", "a65", "65岁以上-椅子辅助版", true, false, null, null, "t"))
        repo.db.courseDao().upsertAll(listOf(CachedCourseEntity("c-$id", id, "c", "课", 1, 1, "A", false, "h", "{}", null, "active", null, "t")))
        repeat(pending) { repo.db.pendingSessionDao().insertIgnore(PendingSessionEntity("k$it-$id", id, "c-$id", "c", null, "t", "{}", null, null, 0, it.toLong(), owner = owner)) }
    }

    private fun creds(url: String, kind: String = "mobile_account", bound: String? = null, user: String? = "a") = AuthCredentials(url, "tok", kind, bound, bound?.let { "夏老" }, user).verified(*(bound?.let { arrayOf(it) } ?: seeded.toTypedArray()), principal = bound ?: user!!)
    private suspend fun pendingIds() = repo.db.pendingSessionDao().listAll().map { it.profileId }

    private fun openVm(): AppViewModel {
        inst.runOnMainSync { vm = AppViewModel(app) }
        until("本机登录检查完成") { vm!!.screen.value != AppScreen.CHECKING && !vm!!.busy.value }
        return vm!!
    }

    private fun onMain(f: () -> Unit) = inst.runOnMainSync(f)

    // 模拟已练完、还没保存的页面，不实际播放课程。
    private fun showSummary(v: AppViewModel) {
        val f = AppViewModel::class.java.getDeclaredField("_screen").apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val flow = f.get(v) as kotlinx.coroutines.flow.MutableStateFlow<AppScreen>
        onMain { flow.value = AppScreen.SUMMARY }
    }

    private fun until(what: String, ms: Long = 8000, cond: () -> Boolean) {
        val end = System.currentTimeMillis() + ms
        while (System.currentTimeMillis() < end) {
            if (cond()) return
            Thread.sleep(50)
        }
        assertTrue("等不到：$what（屏=${vm?.screen?.value} 错=${vm?.error?.value} 忙=${vm?.busy?.value}）", cond())
    }

    // ---------- 没传的练习记录 ----------

    @Test
    fun 补传撤下失效行_保留重发的新课和别的档案_慢刷新不能写回旧课() = runBlocking {
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start {
            when (it.path) {
                "/api/mobile/today" -> {
                    entered.countDown()
                    release.await(8, java.util.concurrent.TimeUnit.SECONDS)
                    ok("""{"profile":{"id":"$idA","version":2},"activeCourses":[{"id":"c-$idA","envelope":{"course":{"id":"c","name":"旧课"}}}]}""")
                }
                "/api/mobile/sessions" -> ok("""{"ok":true,"status":"accepted","staleCourse":true,"profileVersion":3,"activeCourseRecordIds":["new"]}""")
                else -> normal(it, idA, idB)
            }
        }
        seed(idA)
        seed(idB, pending = 0)
        val old = repo.db.courseDao().getByRecordId("c-$idA")!!
        val fresh = old.copy(courseRecordId = "new")
        repo.db.courseDao().upsertAll(listOf(fresh))
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setLookOk(idA, true)
        val late = async(Dispatchers.IO) { repo.refreshTodayForProfile(idA) }
        try {
            assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
            assertEquals(1, repo.flushPendingSessions().syncedCount)
        } finally {
            release.countDown()
        }
        late.await()
        assertNull(repo.db.courseDao().getByRecordId(old.courseRecordId))
        assertEquals(fresh,repo.db.courseDao().getByRecordId(fresh.courseRecordId))
        assertEquals("active", repo.db.courseDao().getByRecordId("c-$idB")?.status)
        assertTrue(pendingIds().isEmpty())
    }

    @Test
    fun 旧服务明确作废或重复收件_刷新失败也不续旧课_只清成功的记录() = runBlocking {
        var signal = """"staleCourse":true"""
        val srv = start {
            if (it.path == "/api/mobile/profiles") list(idA)
            else if (it.path == "/api/mobile/sessions" && !it.body.contains("k1-")) ok("""{"ok":true,$signal}""")
            else err(503, "BUSY")
        }
        repo.tokenStore.saveCredentials(creds(srv.url))
        for (s in listOf(signal, """"invalidatedCourses":[{"courseId":"c"}]""", """"status":"duplicate"""")) {
            signal = s
            seed(idA, pending = 2)
            assertEquals(1, repo.flushPendingSessions().syncedCount)
            assertTrue(repo.db.courseDao().listByProfile(idA).none { it.status == "active" })
            assertEquals("k1-$idA", repo.db.pendingSessionDao().listAll().single().idempotencyKey)
        }
        assertEquals(3, srv.log.count { it.path == "/api/mobile/today" })
    }

    @Test
    fun 登录失效以后换个人登录_前一个人的课清掉_没传的不清也不送() = runBlocking {
        var current = idB
        val srv = start { normal(it, current) }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url, user = "a"))
        repo.markLost()
        assertEquals("account", repo.prefsStore.lostFlow.first())
        assertTrue(repo.tokenStore.readState() is CredentialState.Empty)
        repo.loginWithPassword(srv.url, "b", "x")
        assertEquals(listOf(idB), repo.db.profileDao().listAll().map { it.profileId })
        assertTrue(repo.db.courseDao().listByProfile(idA).isEmpty())
        assertEquals("没传的留着", listOf(idA), pendingIds())
        assertTrue("别的档案的不送", srv.log.none { it.path == "/api/mobile/sessions" })
        repo.flushPendingSessions()
        // 再刷新、再切换：先留着的不会悄悄没了
        repo.refreshAllProfilesAndToday()
        repo.refreshAllProfilesAndToday()
        assertEquals(listOf(idA), pendingIds())
        assertTrue(srv.log.none { it.path == "/api/mobile/sessions" })
        assertEquals("", repo.prefsStore.lostFlow.first())
        // 又登回 A：补传
        current = idA
        val back = srv
        repo.tokenStore.saveCredentials(creds(srv.url, user = "b"))
        repo.markLost()
        repo.loginWithPassword(back.url, "a", "x")
        assertTrue("登回来补传", pendingIds().isEmpty())
        assertEquals(1, back.log.count { it.path == "/api/mobile/sessions" })
        seed(idB)
        assertEquals(listOf(idB), pendingIds())
        repo.logout()
        assertEquals(listOf(idB), pendingIds())
    }

    @Test
    fun 登录失效以后同一个账号登录_马上补传() = runBlocking {
        val srv = start { normal(it, idA) }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url, user = "a"))
        repo.markLost()
        repo.loginWithPassword(srv.url, "a", "x")
        assertTrue(pendingIds().isEmpty())
        assertEquals(1, srv.log.count { it.path == "/api/mobile/sessions" })
    }

    @Test
    fun 换个人登录_列表没取到_不解锁也不进今天页() = runBlocking {
        val srv = start { if (it.path == "/api/mobile/profiles") err(503, "BUSY") else normal(it, idB) }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url, user = "a"))
        repo.markLost()
        val v = openVm()
        until("锁着") { v.screen.value == AppScreen.LOST }
        onMain { v.leaveLost() }
        onMain { v.loginWithPassword(srv.url, "b", "x") }
        until("登录报错") { v.error.value != null && !v.busy.value }
        assertEquals(AppScreen.CONNECT, v.screen.value)
        assertTrue(repo.tokenStore.readState() is CredentialState.Empty)
        assertEquals("account", repo.prefsStore.lostFlow.first())
        assertEquals(listOf(idA), pendingIds())
    }

    @Test
    fun 绑了别的档案_没传的留着_退出也不清() = runBlocking {
        val srv = start { normal(it, idB) }
        seed(idA, pending = 2, owner = creds(srv.url, "mobile_bound", idA, null).owner(idA))
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        repo.markLost()
        repo.loginWithPairCode(srv.url, "code")
        assertEquals(listOf(idA, idA), pendingIds())
        assertTrue(repo.db.profileDao().listAll().none { it.profileId == idA })
        repo.logout()
        assertEquals(2, pendingIds().size)
    }

    @Test
    fun 登录着_档案从列表里消失只清可读缓存_待传仍保留() = runBlocking {
        var profiles: Pair<Int, String> = list(idA, idB)
        val srv = start { if (it.path == "/api/mobile/profiles") profiles else if (it.path == "/api/mobile/sessions") err(500, "BUSY") else normal(it, idA) }
        seed(idA)
        seed(idB)
        repo.tokenStore.saveCredentials(creds(srv.url))
        // 地址被别的服务接走了：回一个没有 profiles 的 JSON、或者 id 不像的，都报错、什么都不动
        for (bad in listOf(ok("{}"), ok("""{"profiles":[{"id":"1","code":"x","age":"a18","product":"p"}]}"""))) {
            profiles = bad
            assertTrue(runCatching { repo.refreshAllProfilesAndToday() }.isFailure)
            assertEquals(2, repo.db.profileDao().listAll().size)
            assertEquals(2, pendingIds().size)
        }
        profiles = list()
        repo.refreshAllProfilesAndToday()
        assertEquals("一份都没有：没传的不动", 2, pendingIds().size)
        repo.db.pendingSessionDao().clearAll()
        seed(idA)
        seed(idB)
        profiles = list(idA)
        assertTrue(repo.refreshAllProfilesAndToday())
        assertEquals(setOf(idA,idB), pendingIds().toSet())
        assertTrue(repo.db.courseDao().listByProfile(idB).isEmpty())
    }

    @Test
    fun 原凭据联网迁移且同身份换地址后只传原授权() = runBlocking {
        var accept = false
        val srv = start { if (it.path == "/api/mobile/sessions" && !accept) err(503, "BUSY") else normal(it, idA) }
        val old = AuthCredentials(srv.url, "original", "mobile_account", null, null, "A")
        seed(idA, owner = old.legacyOwner())
        repo.db.dayDao().store(dayFixture(idA,"a18",old.legacyOwner()).cache)
        repo.db.dayDao().reserve(com.yangxia.app.storage.StartTicket(idA,old.legacyOwner(),"original-ticket"))
        repo.tokenStore.saveCredentials(old)
        repo.refreshAllProfilesAndToday()
        val migrated = repo.tokenStore.loadCredentials()!!.owner(idA)
        assertEquals(migrated, repo.db.pendingSessionDao().listAll().single().owner)
        assertEquals("original-ticket", repo.db.dayDao().ticket(idA,migrated)?.event)
        repo.logout()
        assertEquals(listOf(idA), pendingIds())
        accept = true
        val changedUrl = srv.url.replace("127.0.0.1","localhost")
        approveFixtureServer(changedUrl)
        val same = repo.loginWithPassword(changedUrl, "a", "x")
        assertEquals(migrated, same.owner(idA))
        assertTrue(pendingIds().isEmpty())
        assertEquals("grant-$idA", srv.log.single { it.path == "/api/mobile/sessions" }.grant)
    }

    @Test
    fun 旧凭据在换绑后不能认领_新登录同名也不能认领() = runBlocking {
        val srv = start { normal(it, idA) }
        val old = AuthCredentials(srv.url, "original", "mobile_account", null, null, "a")
        seed(idA, owner = old.legacyOwner())
        repo.db.dayDao().store(dayFixture(idA,"a18",old.legacyOwner()).cache)
        repo.tokenStore.saveCredentials(old)
        srv.identity.changed = true
        repo.refreshAllProfilesAndToday()
        repo.logout()
        repo.loginWithPassword(srv.url,"a","x")
        assertEquals(old.legacyOwner(), repo.db.pendingSessionDao().listAll().single().owner)
        assertTrue(srv.log.none { it.path == "/api/mobile/sessions" })
        assertTrue(runCatching { repo.requireDay(idA) }.exceptionOrNull()?.message.orEmpty().contains("重新登录不能恢复"))
    }

    @Test
    fun 同址异库及同档案重新配对换代均隔离() = runBlocking {
        val srv = start { normal(it,idA) }
        val original = repo.loginWithPairCode(srv.url,"first")
        seed(idA, owner = original.owner(idA))
        repo.logout()
        srv.identity.instance = "different"
        repo.loginWithPairCode(srv.url,"second")
        assertEquals(listOf(idA), pendingIds())
        repo.logout()
        srv.identity.instance = "fixture"
        srv.identity.generation = "-new"
        srv.identity.changed = true
        repo.loginWithPairCode(srv.url,"third")
        assertEquals(original.owner(idA), repo.db.pendingSessionDao().listAll().single().owner)
        assertTrue(srv.log.none { it.path == "/api/mobile/sessions" })
        assertTrue(runCatching { repo.requireDay(idA) }.exceptionOrNull()?.message.orEmpty().contains("已隔离保留"))
    }

    @Test
    fun 名单之后授权改变也保留原队列并清除可读副本() = runBlocking {
        val srv = start { if (it.path == "/api/mobile/sessions") err(409,"GRANT_CHANGED") else normal(it,idA) }
        seed(idA)
        val current = creds(srv.url)
        repo.tokenStore.saveCredentials(current)
        repo.flushPendingSessions()
        assertEquals("grant-$idA", srv.log.single { it.path == "/api/mobile/sessions" }.grant)
        assertEquals(current.owner(idA), repo.db.pendingSessionDao().listAll().single().owner)
        assertTrue(repo.db.profileDao().listAll().isEmpty())
        assertTrue(repo.db.courseDao().listByProfile(idA).isEmpty())
    }

    @Test
    fun 旧请求迟到的失效回执不能清新登录() = runBlocking {
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start {
            if (it.path == "/api/mobile/today" && idA in it.query) {
                entered.countDown()
                release.await(10,java.util.concurrent.TimeUnit.SECONDS)
                err(401,"SESSION_REVOKED")
            } else normal(it,idB)
        }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url))
        val late = async(Dispatchers.IO) { runCatching { repo.refreshTodayForProfile(idA) } }
        try {
            assertTrue(entered.await(5,java.util.concurrent.TimeUnit.SECONDS))
            repo.logout()
            repo.loginWithPassword(srv.url,"b","x")
        } finally { release.countDown() }
        assertTrue(late.await().isFailure)
        assertEquals("b",repo.tokenStore.loadCredentials()?.identity?.principalId)
        assertEquals(listOf(idB),repo.db.profileDao().listAll().map { it.profileId })
        assertEquals(listOf(idA),pendingIds())
    }

    @Test
    fun 名单刚核过后读档失权_移除可读副本_代理错误不清() = runBlocking {
        var response = err(403,"PROXY")
        val srv = start { if (it.path == "/api/mobile/today" || it.path == "/api/mobile/consents") response else normal(it,idA,idB) }
        seed(idA)
        seed(idB)
        repo.tokenStore.saveCredentials(creds(srv.url))
        for (id in listOf(idA,idB)) {
            repo.prefsStore.markPartDone("c-$id", java.time.LocalDate.now().toString())
            repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(id,"R1"))
        }
        assertTrue(runCatching { repo.refreshTodayForProfile(idA) }.isFailure)
        assertNotNull(repo.db.courseDao().getByRecordId("c-$idA"))
        response = err(404,"PROFILE_NOT_FOUND")
        assertTrue(runCatching { repo.refreshTodayForProfile(idA) }.isFailure)
        assertNull(repo.db.courseDao().getByRecordId("c-$idA"))
        assertNotNull(repo.db.courseDao().getByRecordId("c-$idB"))
        assertEquals(setOf("c-$idB"),repo.prefsStore.donePartsFlow.first().map { it.substringBefore('|') }.toSet())
        assertEquals(setOf("$idB|R1"),repo.prefsStore.seenNoticesFlow.first())
        response = err(403,"FORBIDDEN")
        assertTrue(runCatching { repo.fetchConsents(idB) }.isFailure)
        assertTrue(repo.db.profileDao().listAll().isEmpty())
        assertEquals(setOf(idA,idB), pendingIds().toSet())
    }

    @Test
    fun 提交被拒另查名单_仅丢失读权时清缓存() = runBlocking {
        var visible = true
        var remove = false
        val srv = start {
            when (it.path) {
                "/api/mobile/profiles" -> if (visible) list(idA) else list()
                "/api/mobile/sessions" -> { if (remove) visible = false; err(403,"FORBIDDEN") }
                else -> normal(it,idA)
            }
        }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.flushPendingSessions()
        assertNotNull(repo.db.courseDao().getByRecordId("c-$idA"))
        remove = true
        repo.flushPendingSessions()
        assertNull(repo.db.courseDao().getByRecordId("c-$idA"))
        assertEquals(listOf(idA), pendingIds())
    }

    @Test
    fun 未登录时发起的请求在退出之后不能重新打开档案() = runBlocking {
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start {
            if (it.path == "/api/auth/login") {
                entered.countDown()
                release.await(10,java.util.concurrent.TimeUnit.SECONDS)
            }
            normal(it,idA)
        }
        val late = async(Dispatchers.IO) { runCatching { repo.loginWithPassword(srv.url,"a","x") } }
        try {
            assertTrue(entered.await(5,java.util.concurrent.TimeUnit.SECONDS))
            repo.logout()
        } finally { release.countDown() }
        assertTrue(late.await().isFailure)
        assertTrue(repo.tokenStore.readState() is CredentialState.Empty)
        assertTrue(repo.db.profileDao().listAll().isEmpty())
        assertTrue(srv.log.any { it.path == "/api/auth/logout" })
    }

    @Test
    fun 撤回二次确认不能转给其他档案或后来新增的待传() = runBlocking {
        val srv = start { if (it.path == "/api/mobile/sessions") err(503,"BUSY") else normal(it,idA,idB) }
        seed(idA)
        seed(idB)
        repo.tokenStore.saveCredentials(creds(srv.url))
        val original = checkNotNull(repo.withdraw(idA))
        assertTrue(runCatching { repo.withdraw(idB, original) }.isFailure)
        seed(idA, pending = 2)
        assertEquals(2,repo.withdraw(idA, original)?.count)
        assertTrue(srv.log.none { it.path == "/api/mobile/withdraw" })
        assertEquals(3,pendingIds().size)
    }

    @Test
    fun 撤回补传时增删其他档案_仍核对原待传并显示结果() = runBlocking {
        val more = java.util.concurrent.atomic.AtomicBoolean(false)
        val withdrawn = java.util.concurrent.atomic.AtomicBoolean(false)
        val srv = start {
            when {
                it.path == "/api/mobile/profiles" && more.get() -> list(idA, idB)
                it.path == "/api/mobile/sessions" -> err(503, "BUSY")
                it.path == "/api/mobile/withdraw" -> ok().also { withdrawn.set(true) }
                it.path == "/api/mobile/today" && withdrawn.get() -> today(idA, required = status(idA, withdrawn = "今天"))
                else -> normal(it, idA)
            }
        }
        val v = settingsWithPending(srv)
        more.set(true)
        onMain { v.withdraw() }
        until("增档后仍提示待传") { v.withdrawLeft.value != null && !v.busy.value }
        val dialog = checkNotNull(v.withdrawLeft.value)
        assertEquals(1, dialog.pending.count)
        assertTrue(idB in v.creds.value!!.grants)
        assertFalse(withdrawn.get())
        more.set(false)
        onMain { v.withdraw(dialog) }
        until("移除其他档案后仍显示撤回结果") {
            v.screen.value == AppScreen.TODAY && !v.busy.value && v.message.value?.contains("已经撤回") == true
        }
        assertEquals(setOf(idA), v.creds.value!!.grants.keys)
        assertEquals(1, srv.log.count { it.path == "/api/mobile/withdraw" && it.body.contains(idA) })
        assertTrue(pendingIds().isEmpty())
        assertEquals(TodayGate.WITHDRAWN, ConsentLogic.gate(v.repo.consents.value[idA]?.required))
    }

    private suspend fun settingsWithPending(srv: FakeServer): AppViewModel {
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val v = openVm()
        until("初次刷新") { v.repo.consents.value[idA] != null && !v.busy.value && v.devicePrefs.value.activeProfileId == idA }
        onMain { v.openSettings() }
        until("本档设置") { v.settingsConsent.value?.profileId == idA }
        seed(idA)
        return v
    }

    @Test
    fun 撤回二次确认时本档授权已换_关闭旧页并保留记录() = runBlocking {
        val srv = start { if (it.path == "/api/mobile/sessions") err(503, "BUSY") else normal(it, idA) }
        val v = settingsWithPending(srv)
        onMain { v.withdraw() }
        until("提示待传") { v.withdrawLeft.value != null && !v.busy.value }
        val dialog = checkNotNull(v.withdrawLeft.value)
        srv.identity.generation = "-new"
        srv.identity.changed = true
        onMain { v.withdraw(dialog) }
        until("本档失权") { v.screen.value == AppScreen.LOST && !v.busy.value }
        assertNull(v.settingsConsent.value)
        assertNull(v.withdrawLeft.value)
        assertTrue(srv.log.none { it.path == "/api/mobile/withdraw" })
        assertEquals(listOf(idA), pendingIds())
    }

    @Test
    fun 清理中断重启先锁住_原登录联网重核后才解锁() = runBlocking {
        val srv = start { normal(it,idA) }
        seed(idA,pending=0)
        val c = creds(srv.url)
        repo.tokenStore.saveCredentials(c)
        repo.db.dayDao().store(dayFixture(idA,"a18",c.owner(idA)).cache)
        repo.prefsStore.setLookOk(idA,true)
        repo.tokenStore.beginAccessChange()
        val reopened = YangXiaRepository(app)
        try {
            assertTrue(runCatching { reopened.requireDay(idA) }.isFailure)
            reopened.refreshAllProfilesAndToday()
            assertFalse(reopened.tokenStore.needsVerification())
            reopened.tokenStore.clearToken()
            reopened.finishDisconnect()
            assertTrue(reopened.db.profileDao().listAll().isEmpty())
            assertTrue(reopened.db.dayDao().holds(idA).isNotEmpty())
        } finally { reopened.quickJsProvider.close() }
    }

    // 从真实设置入口发出请求。未确认档案、版本或新偏好时不能直接写入。
    private fun submitPlayback(v: AppViewModel) {
        onMain { v.openSettings() }
        until("档案播报偏好已读取") { v.playbackEditor.value?.state?.value?.draft != null }
        onMain {
            val editor = checkNotNull(v.playbackEditor.value)
            val draft = checkNotNull(editor.state.value.draft)
            editor.edit(draft, draft.copy(choice = draft.choice.copy(after = "pluck")))
            editor.save(checkNotNull(editor.state.value.draft))
        }
    }

    @Test
    fun 退出设置后偏好成功仍落本机_同一授权再进设置不能沿用旧预计算或继承回执() = runBlocking {
        val release = java.util.concurrent.CountDownLatch(1)
        val stored = java.util.concurrent.atomic.AtomicBoolean(false)
        val srv = start {
            when {
                it.path == "/api/mobile/playback" -> {
                    release.await(10, java.util.concurrent.TimeUnit.SECONDS)
                    stored.set(true)
                    ok("""{"ok":true,"version":2,"playback":{"breathAfter":"pluck"}}""")
                }
                it.path == "/api/mobile/profiles" && stored.get() -> ok(
                    """{"profiles":[{"id":"$idA","code":"档案","age":"a65","product":"65岁以上-椅子辅助版","version":2,"playback":{"breathAfter":"pluck"}}]}""")
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val v = openVm()
        until("今天") { v.screen.value == AppScreen.TODAY && !v.busy.value }
        submitPlayback(v)
        until("已发偏好修改") { srv.log.any { it.path == "/api/mobile/playback" } }
        try {
            onMain { v.backToToday() }
            val old = CachedCourseEntity("c-$idA", idA, "c", "课", 1, 1, "A", false, "h", "{}", "旧预计算", "active", null, "t")
            repo.db.courseDao().upsertAll(listOf(old))
        } finally { release.countDown() }
        kotlinx.coroutines.withTimeout(8_000) {
            repo.db.profileDao().observeAll().first { rows -> rows.any { it.profileId == idA && it.playbackJson == """{"breathAfter":"pluck"}""" } }
        }
        assertNull(checkNotNull(repo.db.courseDao().getByRecordId("c-$idA")).precomputedPlanJson)
        assertEquals(AppScreen.TODAY, v.screen.value)
        assertNull(v.message.value)
        onMain { v.openSettings() }
        until("同一账号重开取得新版") { v.playbackEditor.value?.state?.value?.draft?.base?.version == 2 }
        val panel = checkNotNull(v.playbackEditor.value).state.value
        assertEquals("pluck", panel.draft!!.choice.after)
        assertFalse(panel.draft!!.canSave)
        assertTrue(panel.message.isBlank())
        assertEquals(1, srv.log.count { it.path == "/api/mobile/playback" })
    }

    @Test
    fun 刷新今日返回撤回后清除播报设置() = runBlocking { playbackWithdrawal(precomputed = false) }

    @Test
    fun 刷新单课预计算返回撤回后清除播报设置() = runBlocking { playbackWithdrawal(precomputed = true) }

    private suspend fun playbackWithdrawal(precomputed: Boolean) {
        val saved = java.util.concurrent.atomic.AtomicBoolean(false)
        val withdrawn = java.util.concurrent.atomic.AtomicBoolean(false)
        val revoked = status(idA, withdrawn = "今天")
        val srv = start {
            when {
                it.path == "/api/mobile/playback" -> {
                    saved.set(true)
                    ok("""{"ok":true,"version":2,"playback":{"breathAfter":"pluck"}}""")
                }
                it.path == "/api/mobile/today" && saved.get() -> {
                    if (precomputed) ok("""{"profile":{"id":"$idA","version":2},"supported":true,"activeCourses":[{"id":"c-$idA","envelope":{"course":{"id":"c","name":"课"}}}]}""")
                    else {
                        withdrawn.set(true)
                        today(idA, required = revoked)
                    }
                }
                it.path == "/api/mobile/courses/c-$idA" && saved.get() && precomputed -> {
                    withdrawn.set(true)
                    err(409, "CONSENT_WITHDRAWN")
                }
                it.path == "/api/mobile/consents" && withdrawn.get() -> ok("""{"blocked":true,"status":$revoked}""")
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val old = repo.prefsStore.prefsFlow.first().useServerPrecomputed
        try {
            repo.prefsStore.update { it.copy(useServerPrecomputed = precomputed) }
            val v = openVm()
            onMain { v.openSettings() }
            until("档案播报偏好与设置页确认已读取") {
                v.playbackEditor.value?.state?.value?.draft != null && v.settingsConsent.value != null
            }
            val editor = checkNotNull(v.playbackEditor.value)
            val draft = checkNotNull(editor.state.value.draft)
            onMain {
                editor.edit(draft, draft.copy(choice = draft.choice.copy(after = "pluck")))
                editor.save(checkNotNull(editor.state.value.draft))
            }
            until("刷新已发现撤回") {
                v.repo.consents.value[idA]?.required?.withdrawRequestedAt != null && !editor.state.value.busy
            }
            assertTrue(withdrawn.get())
            assertEquals(AppScreen.SETTINGS, v.screen.value)
            assertNull(v.playbackEditor.value)
            assertNull(editor.state.value.draft)
            assertFalse(editor.state.value.message.contains("已保存"))
            assertTrue(v.repo.db.courseDao().listByProfile(idA).none { it.status == "active" })
            val reads = srv.log.count { it.path == "/api/mobile/profiles" }
            onMain { editor.reload(); v.backToToday(); v.openSettings() }
            until("重进设置仍提示撤回") { v.settingsConsent.value?.withdrawRequestedAt != null }
            assertNull(v.playbackEditor.value)
            assertEquals(reads, srv.log.count { it.path == "/api/mobile/profiles" })
            assertEquals(1, srv.log.count { it.path == "/api/mobile/playback" })
        } finally {
            repo.prefsStore.update { it.copy(useServerPrecomputed = old) }
        }
    }

    @Test
    fun 在途偏好回执不能覆盖新授权同编号档案() = runBlocking {
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start {
            if (it.path == "/api/mobile/playback") {
                release.await(10, java.util.concurrent.TimeUnit.SECONDS)
                ok("""{"ok":true,"version":2,"playback":{"breathAfter":"pluck"}}""")
            } else normal(it, idA)
        }
        seed(idA, pending = 0)
        val login = creds(srv.url)
        repo.tokenStore.saveCredentials(login)
        val base = repo.readPlayback(login, idA) { true }
        val write = async(Dispatchers.IO) {
            repo.updateProfilePlayback(login, base, com.yangxia.app.data.PlaybackPreferences(after = "pluck")) { true }
        }
        try {
            until("已发偏好修改") { srv.log.any { it.path == "/api/mobile/playback" } }
            repo.tokenStore.saveCredentials(login.copy(grants = mapOf(idA to "new-grant")))
            val row = checkNotNull(repo.db.courseDao().getByRecordId("c-$idA"))
            repo.db.courseDao().upsertAll(listOf(row.copy(precomputedPlanJson = "新授权的课程")))
        } finally { release.countDown() }
        assertFalse(write.await().cached)
        assertNull(repo.db.profileDao().getById(idA)?.playbackJson)
        assertEquals("新授权的课程", repo.db.courseDao().getByRecordId("c-$idA")?.precomputedPlanJson)
    }

    // ---------- 登录失效 ----------

    @Test
    fun 别的服务回的401不锁_养夏的登录失效不管哪个请求碰上都锁() = runBlocking {
        var todayResp: Pair<Int, String>? = null
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start {
            when {
                it.path == "/api/mobile/today" && todayResp != null -> todayResp!!
                it.path == "/api/mobile/playback" -> {
                    release.await(10, java.util.concurrent.TimeUnit.SECONDS)
                    err(401, "SESSION_REVOKED")
                }
                else -> normal(it, idA)
            }
        }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        todayResp = err(401, "BASIC_AUTH")
        val v = openVm()
        until("刷新报错") { v.error.value != null && !v.busy.value }
        assertEquals(AppScreen.TODAY, v.screen.value)
        assertNotNull(repo.tokenStore.loadCredentials())
        // 改播放偏好碰上登录失效：也锁
        todayResp = null
        submitPlayback(v)
        until("已发偏好修改") { srv.log.any { it.path == "/api/mobile/playback" } }
        onMain { v.backToToday() }
        release.countDown()
        until("锁住") { v.screen.value == AppScreen.LOST }
        assertTrue(repo.tokenStore.readState() is CredentialState.Empty)
        onMain { v.backToToday() }
        assertEquals("回不了今天页", AppScreen.CONNECT, v.screen.value)
        // 锁住以后拿着课直接开：不给练
        seed(idA, pending = 0)
        repo.prefsStore.setLookOk(idA, true)
        val course = repo.db.courseDao().getByRecordId("c-$idA")!!
        onMain { v.startCourse(course) }
        Thread.sleep(800)
        assertEquals(AppScreen.CONNECT, v.screen.value)
        assertFalse(com.yangxia.app.service.WorkoutPlaybackBus.isActiveWorkout())
        assertEquals(YangXiaRepository.StartBlock.SIGNED_OUT, repo.startBlock(idA))
        assertTrue("每个请求都带版本头", srv.log.all { it.client == "android/3" })
        assertTrue(srv.log.map { it.method }.toSet().containsAll(setOf("GET", "POST", "PATCH")))
    }

    @Test
    fun 冷启动立即收到另一档案深链_须先确认且取消不换档() = runBlocking {
        val srv = start { normal(it, idA, idB) }
        seed(idA, pending = 0)
        seed(idB, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        // 与 MainActivity 冷启动相同，在创建 ViewModel 的这一轮直接交给路由，不等界面或联网刷新。
        onMain {
            vm = AppViewModel(app).also { it.handleDeepLink("yangxia://profile/$idB") }
        }
        val v = vm!!
        until("确认跨档且首次刷新结束") { v.deepLinkDialog.value?.confirmTargetProfileId == idB && !v.busy.value }
        assertEquals(idA, repo.prefsStore.prefsFlow.first().activeProfileId)
        onMain { v.dismissDeepLinkDialog() }
        assertNull(v.deepLinkDialog.value)
        assertEquals(idA, repo.prefsStore.prefsFlow.first().activeProfileId)
    }

    @Test
    fun 深链换档确认后取课期间进入总结_保留原档和待保存页面() = runBlocking {
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start { req ->
            if (req.path == "/api/mobile/today" && idB in req.query) {
                entered.countDown()
                release.await(8,java.util.concurrent.TimeUnit.SECONDS)
                today(idB)
            } else normal(req,idA,idB)
        }
        seed(idA, pending = 0)
        seed(idB, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        val v = openVm()
        until("刷新好") { !v.busy.value && srv.log.any { it.path == "/api/mobile/today" } }
        onMain { v.handleDeepLink("yangxia://profile/$idB") }
        until("要确认切换") { v.deepLinkDialog.value?.confirmTargetProfileId == idB }
        try {
            onMain { v.confirmDeepLinkSwitch() }
            assertTrue(entered.await(8,java.util.concurrent.TimeUnit.SECONDS))
            showSummary(v)
        } finally {
            release.countDown()
        }
        until("换档回执不能覆盖总结") { v.deepLinkDialog.value != null }
        assertEquals(AppScreen.SUMMARY,v.screen.value)
        assertEquals(idA,repo.prefsStore.prefsFlow.first().activeProfileId)
        onMain {
            v.dismissDeepLinkDialog()
            v.handleDeepLink("yangxia://today")
        }
        until("直接打开今天页也不能覆盖总结") { v.deepLinkDialog.value != null }
        assertEquals(AppScreen.SUMMARY,v.screen.value)
    }

    @Test
    fun 深链换档回执迟到_不能覆盖后来手选的档案() = runBlocking {
        val idC = "00000000-0000-4000-8000-00000000000c"
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start { req ->
            when {
                req.path == "/api/mobile/today" && idB in req.query -> {
                    entered.countDown()
                    release.await(12,java.util.concurrent.TimeUnit.SECONDS)
                    today(idB)
                }
                req.path == "/api/mobile/today" && idC in req.query -> today(idC)
                else -> normal(req,idA,idB,idC)
            }
        }
        for (id in listOf(idA,idB,idC)) seed(id,pending=0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        val v = openVm()
        until("刷新好") { !v.busy.value && srv.log.any { it.path == "/api/mobile/today" } }
        onMain { v.handleDeepLink("yangxia://profile/$idB") }
        until("要确认切换") { v.deepLinkDialog.value?.confirmTargetProfileId == idB }
        lateinit var switch: kotlinx.coroutines.Job
        try {
            onMain { switch = checkNotNull(v.confirmDeepLinkSwitch()) }
            assertTrue(entered.await(8,java.util.concurrent.TimeUnit.SECONDS))
            onMain { v.switchProfile(idC) }
            until("已手选第三份档案") { v.devicePrefs.value.activeProfileId == idC }
        } finally {
            release.countDown()
        }
        kotlinx.coroutines.withTimeout(10_000) { switch.join() }
        until("手选档案刷新完成") { !v.busy.value }
        assertEquals(idC,repo.prefsStore.prefsFlow.first().activeProfileId)
    }

    @Test
    fun 深链切换档案碰上登录失效_锁着回不到今天页() = runBlocking {
        var revoked = false
        val srv = start { if (revoked && it.path == "/api/mobile/today") err(401, "SESSION_REVOKED") else normal(it, idA, idB) }
        seed(idA, pending = 0)
        seed(idB, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        for (id in listOf(idA, idB)) repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(id, "v-风险告知"))
        val v = openVm()
        until("刷新好") { v.screen.value == AppScreen.TODAY && !v.busy.value && srv.log.any { it.path == "/api/mobile/today" } }
        revoked = true
        onMain { v.handleDeepLink("yangxia://profile/$idB") }
        until("要确认切换") { v.deepLinkDialog.value?.confirmTarget != null }
        onMain { v.confirmDeepLinkSwitch() }
        until("锁住") { v.creds.value == null && v.screen.value == AppScreen.LOST }
        Thread.sleep(800)
        assertEquals("没有别的步骤又切回今天页", AppScreen.LOST, v.screen.value)
    }

    @Test
    fun 在练完页碰上登录失效_先不动_回今天页再锁() = runBlocking {
        val release = java.util.concurrent.CountDownLatch(1)
        val srv = start {
            if (it.path == "/api/mobile/playback") {
                release.await(10, java.util.concurrent.TimeUnit.SECONDS)
                err(401, "SESSION_EXPIRED")
            } else normal(it, idA)
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val v = openVm()
        until("刷新好") { v.screen.value == AppScreen.TODAY && !v.busy.value && srv.log.any { it.path == "/api/mobile/today" } }
        submitPlayback(v)
        until("已发偏好修改") { srv.log.any { it.path == "/api/mobile/playback" } }
        showSummary(v)
        release.countDown()
        until("请求回来") { repo.tokenStore.readState() is CredentialState.Empty }
        Thread.sleep(500)
        assertEquals("练完页没被切走", AppScreen.SUMMARY, v.screen.value)
        assertNotNull(v.creds.value)
        onMain { v.backToToday() } // 丢弃
        until("回到今天页就锁") { v.screen.value == AppScreen.LOST && v.creds.value == null }
    }

    // ---------- 撤回 ----------

    @Test
    fun 今天旧课迟到_不能覆盖先返回的作废清单() = runBlocking {
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        val first = java.util.concurrent.atomic.AtomicBoolean(true)
        val srv = start {
            when {
                it.path != "/api/mobile/today" -> normal(it, idA)
                first.getAndSet(false) -> {
                    entered.countDown()
                    release.await(8, java.util.concurrent.TimeUnit.SECONDS)
                    ok("""{"profile":{"id":"$idA"},"supported":true,"activeCourses":[{"id":"c-$idA","envelope":{"course":{"id":"c","name":"旧课"}}}]}""")
                }
                else -> ok("""{"profile":{"id":"$idA"},"supported":true,"invalidatedCourses":[{"id":"c-$idA","invalidatedReason":"这节课已作废"}]}""")
            }
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val late = async(Dispatchers.IO) { repo.refreshTodayForProfile(idA) }
        assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
        try {
            repo.refreshTodayForProfile(idA)
        } finally {
            release.countDown()
        }
        late.await()
        assertEquals("invalidated", repo.db.courseDao().getByRecordId("c-$idA")?.status)
    }

    @Test
    fun 今天和确认的明确撤回_名单新增其他档案且回执迟到也要停课() = runBlocking {
        val idC = "00000000-0000-4000-8000-00000000000c"
        val entered = java.util.concurrent.CountDownLatch(2)
        val release = java.util.concurrent.CountDownLatch(1)
        val first = java.util.concurrent.atomic.AtomicBoolean(true)
        val srv = start {
            when {
                it.path == "/api/mobile/consents" -> {
                    entered.countDown()
                    release.await(8, java.util.concurrent.TimeUnit.SECONDS)
                    ok("""{"blocked":true,"status":${status(idB, withdrawn = "今天")}}""")
                }
                it.path == "/api/mobile/today" && first.getAndSet(false) -> {
                    entered.countDown()
                    release.await(8, java.util.concurrent.TimeUnit.SECONDS)
                    today(idA, required = status(idA, withdrawn = "今天"))
                }
                it.path == "/api/mobile/today" -> today(idB, required = status(idB, item("健康信息", "缺", true)))
                else -> normal(it, idA, idB, idC)
            }
        }
        seed(idA, pending = 0)
        seed(idB, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setLookOk(idA, true)
        repo.prefsStore.setLookOk(idB, true)
        val lateToday = async(Dispatchers.IO) { repo.refreshTodayForProfile(idA) }
        val lateConsent = async(Dispatchers.IO) { repo.fetchConsents(idB) }
        assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
        try {
            repo.refreshTodayForProfile(idB)
            // 补传只核对名单，不再取 A 的课程。原会话和 A、B 的授权均未变。
            repo.flushPendingSessions()
            assertEquals(setOf(idA, idB, idC), repo.tokenStore.loadCredentials()!!.grants.keys)
        } finally {
            release.countDown()
        }
        lateToday.await()
        lateConsent.await()
        for (id in listOf(idA, idB)) {
            assertEquals(TodayGate.WITHDRAWN, ConsentLogic.gate(repo.consents.value[id]?.required))
            assertFalse(repo.consentAllows(id))
            assertTrue(id in repo.prefsStore.withdrawnFlow.first())
            assertTrue(repo.db.courseDao().listByProfile(id).none { it.status == "active" })
        }
    }

    @Test
    fun 同一批只按本节结果报告_旧的成功不能盖掉这节失败() = runBlocking {
        val srv = start {
            if (it.path == "/api/mobile/sessions" && it.body.contains("new-key")) err(503, "BUSY")
            else normal(it, idA)
        }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url))
        val old = repo.db.pendingSessionDao().listAll().single()
        val report = repo.enqueueAndFlush(old.copy(idempotencyKey = "new-key", createdAt = 1))
        assertEquals(1, report.syncedCount)
        assertEquals(SaveResult.PENDING, report.current)
        assertEquals("new-key", repo.db.pendingSessionDao().listAll().single().idempotencyKey)
        val next = repo.enqueueAndFlush(old.copy(idempotencyKey = "next", createdAt = 2))
        assertEquals(SaveResult.SYNCED, next.current)
    }

    @Test
    fun 菜单确认不算看过训练须知_只记本人菜单这一份() = runBlocking {
        val srv = start { normal(it, idA) }
        seed(idA, pending = 0)
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        // 本机原先有资格。菜单回应里训练须知已换版，不能继续沿用。
        repo.prefsStore.setLookOk(idA, true)
        repo.confirmConsent(idA, "风险告知", "v-风险告知", scope = "菜单")
        assertTrue(srv.log.single().body.contains("\"scope\":\"菜单\""))
        assertTrue(repo.prefsStore.seenNoticesFlow.first().isEmpty())
        assertFalse(idA in repo.prefsStore.lookOkFlow.first())
        assertFalse(repo.consentAllows(idA))
    }

    @Test
    fun 预计算到第二部分才得知整天作废_第一部分也不能留在缓存() = runBlocking {
        val srv = start {
            when (it.path) {
                "/api/mobile/today" -> ok("""{"profile":{"id":"$idA"},"activeCourses":[
                    {"id":"c-$idA","day":"A","part":1,"parts":2,"envelope":{"course":{"id":"c","name":"第一部分"}}},
                    {"id":"second","day":"A","part":2,"parts":2,"envelope":{"course":{"id":"d","name":"第二部分"}}}]}""")
                "/api/mobile/courses/second" -> err(409, "COURSE_INVALIDATED")
                "/api/mobile/courses/c-$idA" -> err(503, "BUSY")
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val old = repo.prefsStore.prefsFlow.first().useServerPrecomputed
        try {
            repo.prefsStore.update { it.copy(useServerPrecomputed = true) }
            repo.refreshTodayForProfile(idA)
            assertEquals("invalidated", repo.db.courseDao().getByRecordId("c-$idA")?.status)
            assertTrue(repo.db.courseDao().listByProfile(idA).none { it.status == "active" })
        } finally {
            repo.prefsStore.update { it.copy(useServerPrecomputed = old) }
        }
    }

    @Test
    fun 单部分替代最后才报作废_整批撤销且后续断网不能恢复旧缓存() = runBlocking {
        fun row(id: String, day: String, variant: String = "") =
            """{"id":"$id","day":"$day","batchId":"batch-$day","variant":"$variant","envelope":{"course":{"id":"$id","name":"课"}}}"""
        val courses = listOf(row("base","C"), row("cable","C","swap-cable"), row("row","C","swap-row"), row("other","B"))
        val srv = start {
            when (it.path) {
                "/api/mobile/today" -> ok("""{"profile":{"id":"$idA"},"supported":true,"activeCourses":[${courses.joinToString()}]}""")
                "/api/mobile/courses/row" -> err(409, "COURSE_INVALIDATED")
                "/api/mobile/courses/other" -> throw java.io.IOException("模拟作废之后断网")
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val old = repo.prefsStore.prefsFlow.first().useServerPrecomputed
        try {
            repo.prefsStore.update { it.copy(useServerPrecomputed = false) }
            repo.refreshTodayForProfile(idA)
            val dao = repo.db.courseDao()
            assertEquals(4, dao.listByProfile(idA).count { it.status == "active" })
            repo.prefsStore.update { it.copy(useServerPrecomputed = true) }
            repo.refreshTodayForProfile(idA)
            assertTrue(srv.log.any { it.path == "/api/mobile/courses/other" })
            for (id in listOf("base", "cable", "row")) assertEquals("invalidated", dao.getByRecordId(id)?.status)
            assertEquals("active", dao.getByRecordId("other")?.status)
        } finally {
            repo.prefsStore.update { it.copy(useServerPrecomputed = old) }
        }
    }

    @Test
    fun 单课预计算已作废或已撤回_不能回退成可练() = runBlocking {
        var code = "COURSE_INVALIDATED"
        val srv = start {
            when (it.path) {
                "/api/mobile/today" -> ok("""{"profile":{"id":"$idA"},"supported":true,"activeCourses":[{"id":"c-$idA","envelope":{"course":{"id":"c","name":"课"}}}]}""")
                "/api/mobile/courses/c-$idA" -> err(409, code)
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val old = repo.prefsStore.prefsFlow.first().useServerPrecomputed
        try {
            repo.prefsStore.update { it.copy(useServerPrecomputed = true) }
            repo.refreshTodayForProfile(idA)
            assertEquals("invalidated", repo.db.courseDao().getByRecordId("c-$idA")?.status)
            code = "CONSENT_WITHDRAWN"
            seed(idA, pending = 0)
            repo.refreshTodayForProfile(idA)
            assertFalse(repo.consentAllows(idA))
            assertTrue(repo.db.courseDao().listByProfile(idA).none { it.status == "active" })
        } finally {
            repo.prefsStore.update { it.copy(useServerPrecomputed = old) }
        }
    }

    @Test
    fun 补传才知道撤回_只锁这份_迟到回应和重开都不能解锁_恢复后可以补传() = runBlocking {
        val entered = java.util.concurrent.CountDownLatch(1)
        val release = java.util.concurrent.CountDownLatch(1)
        var restored = false
        val srv = start {
            when {
                it.path == "/api/mobile/consents" && !restored -> {
                    entered.countDown()
                    release.await(8, java.util.concurrent.TimeUnit.SECONDS)
                    consents(idA, false, done.first, done.second)
                }
                it.path == "/api/mobile/sessions" && !restored -> err(409, "CONSENT_WITHDRAWN")
                else -> normal(it, idA, idB)
            }
        }
        seed(idA, pending = 2)
        seed(idB, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        for (id in listOf(idA, idB)) repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(id, "v-风险告知"))
        val old = repo.db.courseDao().getByRecordId("c-$idA")!!
        val late = async(Dispatchers.IO) { repo.fetchConsents(idA) }
        assertTrue(entered.await(5, java.util.concurrent.TimeUnit.SECONDS))
        try {
            repo.flushPendingSessions()
        } finally {
            release.countDown()
        }
        assertNull(late.await())
        assertEquals(1, srv.log.count { it.path == "/api/mobile/sessions" })
        assertEquals(listOf(idA, idA), pendingIds())
        assertFalse(repo.consentAllows(idA))
        assertFalse(repo.stillPlayable(idA,old.courseRecordId,old.snapshotHash,"已撤回"))
        assertTrue(repo.consentAllows(idB))
        assertTrue(repo.db.courseDao().listByProfile(idA).isEmpty())
        assertEquals(TodayGate.WITHDRAWN, ConsentLogic.gate(repo.consents.value[idA]?.required))
        val reopened = YangXiaRepository(app)
        try {
            assertFalse(reopened.consentAllows(idA))
            restored = true
            reopened.fetchConsents(idA)
            assertTrue(reopened.consentAllows(idA))
            assertFalse(reopened.stillPlayable(idA,old.courseRecordId,old.snapshotHash,"恢复后旧课仍然不可用"))
            assertFalse(reopened.db.pendingSessionDao().hadWithdrawal(idA, creds(srv.url).owner(idA)))
            assertEquals(2, reopened.flushPendingSessions().syncedCount)
            assertTrue(pendingIds().isEmpty())
        } finally {
            reopened.quickJsProvider.close()
        }
    }

    @Test
    fun 旧版待传撤回错误_重开断网也锁_不丢记录() = runBlocking {
        val srv = start { err(503, "BUSY") }
        seed(idA)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setLookOk(idA, true)
        repo.db.pendingSessionDao().recordError("k0-$idA", "CONSENT_WITHDRAWN", "已撤回")
        assertFalse(repo.consentAllows(idA))
        assertTrue(repo.db.courseDao().listByProfile(idA).isEmpty())
        repo.flushPendingSessions()
        assertTrue(srv.log.none { it.path == "/api/mobile/sessions" })
        assertEquals(listOf(idA), pendingIds())
    }

    @Test
    fun 撤回_先传没传的_传不上去先问_撤回以后刷新不成也不能练() = runBlocking {
        var withdrawn = false
        val srv = start {
            when {
                it.path == "/api/mobile/sessions" -> err(500, "BUSY")
                it.path == "/api/mobile/withdraw" -> ok().also { withdrawn = true }
                withdrawn && it.path == "/api/mobile/today" -> err(503, "BUSY")
                else -> normal(it, idA)
            }
        }
        seed(idA, owner = creds(srv.url, "mobile_bound", idA, null).owner(idA))
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        repo.prefsStore.setLookOk(idA, true)
        val pending = checkNotNull(repo.withdraw(idA))
        assertEquals(1, pending.count)
        assertFalse(withdrawn)
        assertEquals(1, pendingIds().size)
        val known = com.yangxia.app.consent.ConsentStatusDto(profileId = idA, age = "a65", managed = true)
        assertNull(repo.withdraw(idA, confirmed = pending, known = known))
        assertTrue(withdrawn)
        assertTrue(pendingIds().isEmpty())
        assertTrue("课停了", repo.db.courseDao().listByProfile(idA).none { it.status == "active" })
        assertEquals(TodayGate.WITHDRAWN, ConsentLogic.gate(repo.consents.value[idA]?.required))
        assertFalse(repo.consentAllows(idA))
        assertTrue("代管的：写家里的管理员删", ConsentLogic.deleter(repo.consents.value[idA]!!.required!!) == "家里的管理员")
    }

    // ---------- 第一次练之前 ----------

    @Test
    fun 没看过安全须知_离线也不能练_看过了断网照样能练() = runBlocking {
        var down = true
        val srv = start { if (down) err(503, "BUSY") else normal(it, idA) }
        seed(idA, pending = 0)
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        repo.prefsStore.setActiveProfileId(idA)
        val v = openVm()
        until("刷新报错") { v.error.value != null && !v.busy.value }
        val course = repo.db.courseDao().getByRecordId("c-$idA")!!
        onMain { v.startCourse(course) }
        until("不给练") { v.error.value?.contains("要联网看一遍安全须知") == true && !v.busy.value }
        assertEquals(AppScreen.TODAY, v.screen.value)
        down = false
        onMain { v.refreshAll() }
        until("打开安全须知") { v.screen.value == AppScreen.CONSENT && !v.busy.value }
        assertEquals(listOf("安全须知"), v.consentView.value!!.steps.map { it.title })
        assertTrue("65 岁以上字大一号", v.consentView.value!!.big)
        assertEquals("夏老", v.consentView.value!!.profileCode)
        // 以后再看：还是不能练；再刷新一次、这次取不到，也不放行
        onMain { v.closeConsent() }
        down = true
        onMain { v.refreshAll() }
        until("这次没取到") { v.error.value != null && !v.busy.value }
        onMain { v.startCourse(course) }
        until("点开练又打开安全须知") { v.screen.value == AppScreen.CONSENT && !v.busy.value }
        onMain { v.closeConsent() }
        assertFalse(repo.consentAllows(idA))
        repo.markSeen(idA, "v-风险告知")
        down = true
        assertTrue("看过了，断网照样能练", YangXiaRepository(app).also { it.quickJsProvider.close() }.consentAllows(idA))
    }

    @Test
    fun 换了服务商又没看过安全须知_先看的是安全须知_不看健康信息也能练() = runBlocking {
        val old = item("健康信息", "过期", true)
        val srv = start {
            when (it.path) {
                "/api/mobile/today" -> today(idA, suggested = status(idA, old, done.second))
                "/api/mobile/consents" -> consents(idA, false, old, done.second)
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        repo.prefsStore.setActiveProfileId(idA)
        val v = openVm()
        until("打开安全须知") { v.screen.value == AppScreen.CONSENT }
        assertEquals(listOf("安全须知"), v.consentView.value!!.steps.map { it.title })
        repo.markSeen(idA, "v-风险告知")
        assertTrue(repo.consentAllows(idA))
        until("不忙") { !v.busy.value }
        onMain { v.closeConsent() }
        until("回今天页") { v.screen.value == AppScreen.TODAY }
        until("提示卡") { v.activeConsent.value.second }
        onMain { v.openSuggested() }
        assertEquals(listOf("记哪些健康信息"), v.consentView.value!!.steps.map { it.title })
    }

    @Test
    fun 确认健康信息的回应不带安全须知文字_也不当成不用看() = runBlocking {
        val bare = { st: String -> """{"profileId":"$idA","age":"a65","managed":true,"withdrawRequestedAt":null,"items":[${item("健康信息", st, true)},${done.second}],"notices":[]}""" }
        var net = true
        val srv = start {
            when {
                it.path == "/api/mobile/consents" && it.method == "POST" -> ok("""{"blocked":false,"status":${bare("齐")}}""")
                !net -> err(503, "BUSY")
                it.path == "/api/mobile/consents" -> consents(idA, false, item("健康信息", "过期", true), done.second)
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        repo.refreshTodayForProfile(idA)
        assertEquals(YangXiaRepository.StartBlock.READ_FIRST, repo.startBlock(idA))
        net = false
        repo.confirmConsent(idA, "健康信息", "v-健康信息")
        assertNotNull("安全须知还要看", repo.consents.value[idA]?.firstLook)
        assertFalse(repo.consentAllows(idA))
        assertTrue("重开以后离线也不放行", YangXiaRepository(app).also { it.quickJsProvider.close() }.startBlock(idA) == YangXiaRepository.StartBlock.OFFLINE)
    }

    @Test
    fun 服务器还是旧版_说清楚() = runBlocking {
        val srv = start { if (it.path == "/api/mobile/consents") err(404, "NOT_FOUND") else normal(it, idA) }
        seed(idA, pending = 0)
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        assertEquals(YangXiaRepository.StartBlock.OLD_SERVER, repo.startBlock(idA))
    }

    @Test
    fun 旧确认晚于撤回_回到撤回提示而不直接进入恢复确认() = runBlocking {
        val missing = item("健康信息", "缺", true)
        val withdrawn = status(idA, missing, withdrawn = "今天").replace("v-健康信息", "撤回后的版本")
        val srv = start {
            when {
                it.path == "/api/mobile/today" -> today(idA, required = status(idA, missing))
                it.path == "/api/mobile/consents" && it.method == "POST" -> err(409, "CONSENT_CHANGED")
                it.path == "/api/mobile/consents" -> ok("""{"blocked":true,"status":$withdrawn}""")
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        repo.tokenStore.saveCredentials(creds(srv.url))
        repo.prefsStore.setActiveProfileId(idA)
        val v = openVm()
        until("原确认页") { v.screen.value == AppScreen.CONSENT && !v.busy.value }
        onMain { v.confirmConsentStep() }
        until("回到撤回提示") {
            v.screen.value == AppScreen.TODAY && !v.busy.value &&
                ConsentLogic.gate(v.activeConsent.value.first.required) == TodayGate.WITHDRAWN
        }
        assertNull(v.consentView.value)
        assertNull(v.error.value)
        assertTrue(idA in repo.prefsStore.withdrawnFlow.first())
        assertEquals(1, srv.log.count { it.method == "POST" && it.path == "/api/mobile/consents" })
    }

    @Test
    fun 换版告知先收到撤回_立即锁本档并保留待传() = runBlocking {
        val srv = start { if (it.path == "/api/mobile/change-notice") err(409, "CONSENT_WITHDRAWN") else normal(it, idA, idB) }
        seed(idA)
        seed(idB, pending = 0)
        val login = creds(srv.url)
        repo.tokenStore.saveCredentials(login)
        assertTrue(runCatching { repo.changeNotice(login, idA, null, null) }.isFailure)
        assertEquals(setOf(idA), repo.prefsStore.withdrawnFlow.first())
        assertNull(repo.db.courseDao().getByRecordId("c-$idA"))
        assertNotNull(repo.db.courseDao().getByRecordId("c-$idB"))
        assertEquals(listOf(idA), pendingIds())
    }

    @Test
    fun 看完一条就退出_再进来从下一条看() = runBlocking {
        var health = "缺"
        val srv = start {
            when {
                it.path == "/api/mobile/consents" && it.method == "POST" -> {
                    health = "齐"
                    consents(idA, true, item("健康信息", "齐", true), item("风险告知", "缺", true))
                }
                it.path == "/api/mobile/consents" -> consents(idA, true, item("健康信息", health, true), item("风险告知", "缺", true))
                it.path == "/api/mobile/today" -> today(idA, required = status(idA, item("健康信息", health, true), item("风险告知", "缺", true)))
                else -> normal(it, idA)
            }
        }
        seed(idA, pending = 0)
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        repo.prefsStore.setActiveProfileId(idA)
        val v = openVm()
        until("打开确认页") { v.screen.value == AppScreen.CONSENT && !v.busy.value }
        assertEquals(2, v.consentView.value!!.steps.size)
        onMain { v.confirmConsentStep() }
        onMain { v.confirmConsentStep() } // 连点：只记一次
        until("第二条") { v.consentView.value?.index == 1 && !v.busy.value }
        assertEquals(1, srv.log.count { it.method == "POST" && it.path == "/api/mobile/consents" })
        assertTrue(srv.log.last { it.method == "POST" && it.path == "/api/mobile/consents" }.body.contains("\"seenVersion\":\"v-健康信息\""))
        onMain { v.closeConsent() }
        onMain { v.openConsent(idA) }
        assertEquals(listOf("安全须知"), v.consentView.value!!.steps.map { it.title })
    }

    // ---------- 请升级 ----------

    @Test
    fun 太旧_去请升级那一屏_传得了没传的_能取了就回来() = runBlocking {
        var old = true
        val srv = start { if (old && it.path == "/api/mobile/today") 426 to """{"ok":false,"code":"UPGRADE_REQUIRED","message":"请先装新版","details":{"minAndroidVersionCode":3}}""" else normal(it, idA) }
        seed(idA, pending = 0)
        srv.identity.bound = idA
        repo.tokenStore.saveCredentials(creds(srv.url, "mobile_bound", idA, null))
        repo.prefsStore.setActiveProfileId(idA)
        repo.prefsStore.markNoticeSeen(ConsentLogic.seenKey(idA, "v-风险告知"))
        val v = openVm()
        until("请升级") { v.screen.value == AppScreen.UPGRADE && !v.busy.value }
        assertEquals(3, v.upgradeMin.value)
        seed(idA)
        onMain { v.syncPendingNow() }
        until("传上去了") { srv.log.any { it.path == "/api/mobile/sessions" } && !v.busy.value }
        assertTrue(pendingIds().isEmpty())
        old = false
        onMain { v.retryAfterUpgrade() }
        until("回今天页") { v.screen.value == AppScreen.TODAY && !v.busy.value }
    }
}
