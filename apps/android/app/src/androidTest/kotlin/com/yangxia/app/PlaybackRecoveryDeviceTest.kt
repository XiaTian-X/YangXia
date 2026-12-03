package com.yangxia.app

import android.app.ActivityManager
import android.os.Process
import androidx.activity.ComponentActivity
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.ConsentFlowDeviceTest.FakeServer
import com.yangxia.app.consent.ConsentLogic
import com.yangxia.app.consent.TodayGate
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.player.*
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutPlaybackService
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 只在另起包名的空测试应用跑。用调试包已有的 ComponentActivity 保持前台，走正式 ViewModel 和播放服务。
 * 普通运行每条都清理。另验冷启动时，单独选 withdrawalStopsNextPart 连跑两次，分别传
 * -e coldStart prepare 和 -e coldStart verify。两次之间强停测试应用，保留数据。第一次结束即关闭
 * 回环服务，第二次不启动服务，核对进程确实换过、撤回档案仍停课、另一份档案的缓存仍能播放。
 */
@RunWith(AndroidJUnit4::class)
class PlaybackRecoveryDeviceTest {
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val app = inst.targetContext.applicationContext
    private val a = "00000000-0000-4000-8000-00000000000a"
    private val b = "00000000-0000-4000-8000-00000000000b"
    private val fixtureToken = "playback-fixture-"
    private val bus = WorkoutPlaybackBus

    @Test fun syncedPartContinues() = runBlocking { exercise(201) }
    @Test fun invalidatedDayStopsNextPartAfterSuccessfulRetry() = runBlocking { exercise(200) }
    @Test fun queuedPartContinues() = runBlocking { exercise(503) }
    @Test fun withdrawalStopsNextPart() = runBlocking {
        exercise(409, InstrumentationRegistry.getArguments().getString("coldStart"))
    }

    // 只缩短测试用预计算时间轴。保留黄金样例的动作原文，不生成可发出的课，也不伪造播完状态。
    private val sample by lazy {
        val raw = inst.context.assets.open("golden-player.json").bufferedReader().use { it.readText() }
        val json = kotlinx.serialization.json.Json { ignoreUnknownKeys = true }
        val first = json.parseToJsonElement(raw).jsonObject.getValue("cases").jsonArray.first().jsonObject
        json.decodeFromJsonElement(CourseDto.serializer(), first.getValue("course"))
    }

    private fun course(repo: YangXiaRepository, id: String, n: Int): CachedCourseEntity {
        val key = "$id-$n"
        val c = sample.copy(id = key, coaching = CoachingDto(part = PartDto(n = n, of = 2)))
        val envelope = DeliveryEnvelopeDto(profileId = id, day = "A", snapshotHash = key, course = c)
        val timeline = TimelineDto(events = listOf(TimelineEventDto()), totalDuration = if (n == 1) 2.5 else 30.0)
        val plan = PlayerPlanResultDto(c, PlaybackSettingsDto(), timeline = timeline, units = c.units())
        return CachedCourseEntity(key, id, c.id, c.name, 1, 1, "A", false, key,
            repo.json.encodeToString(envelope), repo.json.encodeToString(plan), "active", null, "t", part = n, parts = 2)
    }

    private suspend fun exercise(code: Int, phase: String? = null) {
        require(phase == null || phase == "prepare" || phase == "verify")
        assumeTrue("只在独立包名中跑", app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        val original = repo.prefsStore.prefsFlow.first()
        var server: FakeServer? = null
        var ownsData = false
        var keep = false
        try {
            val login = repo.tokenStore.loadCredentials()
            if (phase == "verify") {
                check(login != null && login.token.startsWith(fixtureToken) && login.serverUrl.startsWith("http://127.0.0.1:"))
                check(login.token.removePrefix(fixtureToken).toInt() != Process.myPid()) { "请强停测试应用后再验冷启动" }
                check(repo.db.profileDao().listAll().map { it.profileId }.toSet() == setOf(a, b))
                check(repo.db.pendingSessionDao().listAll().single().profileId == a)
                ownsData = true
                assertTrue(a in repo.prefsStore.withdrawnFlow.first())
            } else {
                check(login == null && repo.db.profileDao().listAll().isEmpty() && repo.db.pendingSessionDao().listAll().isEmpty()) {
                    "请使用空的隔离测试包"
                }
                ownsData = true
                repo.logout()
                server = FakeServer {
                    if (it.path != "/api/mobile/sessions") 503 to """{"code":"BUSY","message":"测试端暂时不能刷新"}"""
                    else when (code) {
                        201 -> 201 to """{"ok":true,"status":"accepted","profileVersion":2,"activeCourseRecordIds":["$a-1","$a-2"]}"""
                        200 -> 200 to """{"ok":true,"status":"duplicate","staleCourse":false,"invalidatedCourses":[],"profileVersion":3,"activeCourseRecordIds":[]}"""
                        409 -> 409 to """{"ok":false,"code":"CONSENT_WITHDRAWN","message":"已撤回"}"""
                        else -> 503 to """{"ok":false,"code":"BUSY","message":"稍后重试"}"""
                    }
                }
                repo.tokenStore.saveCredentials(AuthCredentials(server.url, fixtureToken + Process.myPid(), "mobile_account", null, null, "测试"))
                for (id in listOf(a, b)) {
                    repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版", true, false, null, null, "t"))
                    repo.db.courseDao().upsertAll(listOf(course(repo, id, 1), course(repo, id, 2)))
                    repo.prefsStore.setLookOk(id, true)
                }
                repo.prefsStore.setActiveProfileId(a)
            }
            repo.prefsStore.update { it.copy(useServerPrecomputed = true, forceOfflineVoice = true, vibrate = false, voiceVol = 0, cueVol = 0, breathVol = 0) }
            ActivityScenario.launch(ComponentActivity::class.java).use { host ->
                lateinit var v: AppViewModel
                host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
                await(v, "离线刷新结束") { !v.busy.value && v.error.value != null && v.devicePrefs.value.activeProfileId == a }
                if (phase == "verify") verifyOffline(v) else {
                    playAndContinue(v, code)
                    assertEquals(1, server!!.log.count { it.path == "/api/mobile/sessions" })
                }
            }
            keep = phase == "prepare"
        } finally {
            server?.close()
            if (ownsData) {
                bus.abortAndStop(app)
                repo.prefsStore.update { original.copy(activeProfileId = if (keep) a else "") }
                if (!keep) {
                    repo.tokenStore.clearToken()
                    repo.logout()
                }
            }
            repo.quickJsProvider.close()
        }
    }

    private suspend fun await(v: AppViewModel, what: String, ready: () -> Boolean) {
        repeat(300) {
            if (ready()) return
            delay(50)
        }
        fail("等不到$what，页面 ${v.screen.value}，提示 ${v.message.value}，错误 ${v.error.value}，播放 ${bus.state.value.status}")
    }

    // Android 8 起这里只能查本应用的服务，足够核对实际前台状态。
    @Suppress("DEPRECATION")
    private fun foreground() = app.getSystemService(ActivityManager::class.java).getRunningServices(100)
        .any { it.service.className == WorkoutPlaybackService::class.java.name && it.foreground }

    private suspend fun playing(v: AppViewModel, key: String) {
        await(v, "前台播放 $key") {
            val s = bus.state.value
            v.screen.value == AppScreen.WORKOUT && s.courseRecordId == key && s.status == WorkoutPhaseStatus.PLAYING &&
                s.elapsedSec > 0.15 && foreground()
        }
    }

    private suspend fun playAndContinue(v: AppViewModel, code: Int) {
        val first = v.repo.db.courseDao().getByRecordId("$a-1")!!
        inst.runOnMainSync { v.startCourse(first) }
        playing(v, "$a-1")
        await(v, "第一部分自然播完") { v.screen.value == AppScreen.SUMMARY && bus.state.value.status == WorkoutPhaseStatus.COMPLETED }
        assertEquals(listOf(0), bus.state.value.playedEventIndices)
        inst.runOnMainSync { v.submitSummary(emptyList(), "正好", "", emptyMap(), continueNextPart = true) }
        if (code == 200) {
            await(v, "同步成功但整天已作废") { !v.busy.value && v.screen.value == AppScreen.TODAY && !foreground() }
            assertEquals("第 1 部分记录已保存并同步至服务端", v.message.value)
            assertTrue(v.repo.db.pendingSessionDao().listAll().isEmpty())
            assertTrue(v.repo.db.courseDao().listByProfile(a).none { it.status == "active" })
            assertEquals(2, v.repo.db.courseDao().listByProfile(b).count { it.status == "active" })
            assertEquals(WorkoutPhaseStatus.IDLE, bus.state.value.status)
            assertNull(bus.pendingStartPayload)
        } else if (code == 409) {
            await(v, "撤回停课") { !v.busy.value && v.screen.value == AppScreen.TODAY && !foreground() }
            assertEquals("已经撤回同意，第 1 部分记录留在本机", v.message.value)
            assertLocked(v)
        } else {
            playing(v, "$a-2")
            // 这是传给播放器短提示的同一段文字，系统实际绘制的 Toast 需另行目视。
            val queue = v.repo.db.pendingSessionDao().listAll()
            if (code == 201) {
                assertEquals("第 1 部分记录已保存并同步至服务端", v.message.value)
                assertTrue(queue.isEmpty())
            } else {
                assertEquals("第 1 部分记录留在本机，还没同步", v.message.value)
                assertEquals("$a-1", queue.single().courseRecordId)
            }
        }
    }

    private suspend fun assertLocked(v: AppViewModel) {
        await(v, "撤回卡") { ConsentLogic.gate(v.activeConsent.value.first.required) == TodayGate.WITHDRAWN }
        val pending = v.repo.db.pendingSessionDao().listAll().single()
        assertEquals("$a-1", pending.courseRecordId)
        assertEquals("CONSENT_WITHDRAWN", pending.lastErrorCode)
        assertFalse(v.repo.canStart(a))
        assertTrue(v.repo.db.courseDao().listByProfile(a).none { it.status == "active" })
        assertEquals(WorkoutPhaseStatus.IDLE, bus.state.value.status)
        assertNull(bus.pendingStartPayload)
    }

    private suspend fun verifyOffline(v: AppViewModel) {
        assertLocked(v)
        // 即使还握着撤回前的课程对象，也不能开。切换到未撤回的另一份档案，断网照样能播。
        val stale = course(v.repo, a, 2)
        inst.runOnMainSync { v.startCourse(stale) }
        await(v, "拒绝旧课") { !v.busy.value && v.error.value == "已撤回同意，不能开练" }
        assertLocked(v)
        inst.runOnMainSync { v.switchProfile(b) }
        await(v, "切到另一份离线档案") {
            !v.busy.value && v.devicePrefs.value.activeProfileId == b && v.courses.value.any { it.courseRecordId == "$b-1" }
        }
        val other = v.repo.db.courseDao().getByRecordId("$b-1")!!
        inst.runOnMainSync { v.startCourse(other) }
        playing(v, "$b-1")
        assertEquals("CONSENT_WITHDRAWN", v.repo.db.pendingSessionDao().listAll().single().lastErrorCode)
    }
}
