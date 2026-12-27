package com.yangxia.app

import com.yangxia.app.day.*
import java.time.Instant
import android.app.ActivityManager
import android.content.Context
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
import com.yangxia.app.security.CredentialState
import com.yangxia.app.service.finishedIndices
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutPlaybackService
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import com.yangxia.app.ui.practiceTime
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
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
    private enum class Interruption { LOCK, LOCK_WITH_SYMPTOMS, LEAVE_SUMMARY, REOPEN_AND_PROCESS_CLEAR, AFTER_ACK, PREVIOUS_DAY }

    @Test fun syncedPartContinues() = runBlocking { exercise(201) }
    @Test fun invalidatedDayStopsNextPartAfterSuccessfulRetry() = runBlocking { exercise(200) }
    @Test fun losingOtherProfileKeepsCompletedPart() = runBlocking { exercise(201, lostProfile = b) }
    @Test fun losingCurrentProfileKeepsOriginalPendingPart() = runBlocking { exercise(201, lostProfile = a) }
    @Test fun credentialFailureStopsPlaybackAndKeepsOneOriginalSummary() = runBlocking {
        exercise(201, interruption = Interruption.LOCK)
    }
    @Test fun lockedSummaryRetainsSymptomsAcrossReopenAndDuringSave() = runBlocking {
        exercise(201, interruption = Interruption.LOCK_WITH_SYMPTOMS)
    }
    @Test fun laterCredentialFailureCannotReopenAnotherProfilesOldSummary() = runBlocking {
        exercise(201, interruption = Interruption.LEAVE_SUMMARY)
    }
    @Test fun reopeningActivityAndClearedProcessRestoresWorkoutAndUnsavedSummary() = runBlocking {
        exercise(201, interruption = Interruption.REOPEN_AND_PROCESS_CLEAR)
    }
    @Test fun savedWorkoutAndConcurrentStopSurviveExitBeforeClosingSummary() = runBlocking {
        exercise(201, interruption = Interruption.AFTER_ACK)
    }
    @Test fun priorDayPauseWithStaleCourseGoesOnlyToOriginalSummaryAndSavesOnce() = runBlocking {
        exercise(201, interruption = Interruption.PREVIOUS_DAY)
    }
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

    private fun course(repo: YangXiaRepository, id: String, n: Int, longFirst: Boolean = false): CachedCourseEntity {
        val key = "$id-$n"
        val c = sample.copy(id = key, coaching = CoachingDto(part = PartDto(n = n, of = 2)))
        val envelope = DeliveryEnvelopeDto(profileId = id, day = "A", snapshotHash = key, course = c, checks = listOf(PreSessionCheckDto(kind="readiness")))
        val beats = c.plannedPerItem().flatMapIndexed { i,p -> List(p.first) { TimelineEventDto(cueType="rep",isSetFinalRep=true,itemIndex=i) } }
        val timeline = TimelineDto(events = beats, totalDuration = if (n == 1 && !longFirst) 2.5 else 30.0)
        val plan = PlayerPlanResultDto(c, PlaybackSettingsDto(), timeline = timeline, units = c.units())
        return CachedCourseEntity(key, id, c.id, c.name, 1, 1, "A", false, key,
            repo.json.encodeToString(envelope), repo.json.encodeToString(plan), "active", null, "t", part = n, parts = 2, batchId = "batch-$id")
    }

    private suspend fun exercise(code: Int, phase: String? = null, lostProfile: String? = null, interruption: Interruption? = null) {
        val visible = java.util.concurrent.atomic.AtomicReference(listOf(a, b))
        require(phase == null || phase == "prepare" || phase == "verify")
        assumeTrue("只在独立包名中跑", app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        val original = repo.prefsStore.prefsFlow.first()
        var server: FakeServer? = null
        var ownsData = false
        var keep = false
        try {
            if (phase == "verify") {
                val login = repo.tokenStore.loadCredentials()
                check(login != null && login.token.startsWith(fixtureToken) && login.serverUrl.startsWith("http://127.0.0.1:"))
                check(login.token.removePrefix(fixtureToken).toInt() != Process.myPid()) { "请强停测试应用后再验冷启动" }
                check(repo.db.profileDao().listAll().map { it.profileId }.toSet() == setOf(a, b))
                check(repo.db.pendingSessionDao().listAll().single().profileId == a)
                ownsData = true
                assertTrue(a in repo.prefsStore.withdrawnFlow.first())
            } else {
                check(repo.isEmptyFixture()) {
                    "请使用空的隔离测试包"
                }
                ownsData = true
                repo.logout()
                val starts = mutableListOf<Start>()
                val completed = mutableListOf<String>()
                fun ack(status: String, keep: Boolean = true, proof: String = ""): String {
                    val state = blankDay().copy(starts=starts, completedStartIds=completed, closedStartIds=completed)
                    val ids = if (keep) listOf("$a-1","$a-2") else emptyList()
                    return """{"ok":true,"status":"$status",$proof"profileVersion":${starts.size + completed.size + 2},"activeCourseRecordIds":${dayJson.encodeToString(ids)},"serverNow":"${Instant.now()}","canCollectDayEvents":true,"dayState":${dayJson.encodeToString(state)}}"""
                }
                server = FakeServer {
                    when (it.path) {
                        "/api/mobile/profiles" -> directory(*visible.get().toTypedArray())
                        "/api/mobile/day-events" -> {
                            val e = dayJson.decodeFromJsonElement(DayEvent.serializer(),dayJson.parseToJsonElement(it.body).jsonObject.getValue("event"))
                            starts += Start(e.id,e.courseRecordId!!,e.batchId!!,e.variant!!,e.half!!,e.part!!,e.parts!!)
                            201 to ack("accepted")
                        }
                        "/api/mobile/sessions" -> when (code) {
                            201 -> { completed += starts.last().id; 201 to ack("accepted") }
                            200 -> {
                                completed += starts.last().id
                                val body = dayJson.parseToJsonElement(it.body).jsonObject
                                val spec = dayFixture(a, "a18", "test").spec
                                val proof = """"receiptKind":"session","receiptProfileId":"$a","receiptRequestId":${body.getValue("idempotencyKey")},"receiptStartEventId":"${starts.last().id}","id":"original-session","timezone":"Asia/Shanghai","readiness":${dayJson.encodeToString(spec)},"""
                                200 to ack("duplicate", false, proof)
                            }
                            409 -> 409 to """{"ok":false,"code":"CONSENT_WITHDRAWN","message":"已撤回"}"""
                            else -> error("离线用例应已关闭服务")
                        }
                        // 其它刷新模拟网络断开，不把明确的 HTTP 拒绝当成离线。
                        else -> error("合成网络断开")
                    }
                }
                repo.tokenStore.saveCredentials(AuthCredentials(server.url, fixtureToken + Process.myPid(), "mobile_account", null, null, "测试").verified(a,b))
                for (id in listOf(a, b)) {
                    repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版", true, false, null, null, "t"))
                    repo.db.courseDao().upsertAll(listOf(course(repo, id, 1, longFirst = interruption != null), course(repo, id, 2)))
                    repo.prefsStore.setLookOk(id, true)
                    repo.db.dayDao().store(dayFixture(id,"a18",repo.tokenStore.loadCredentials()!!.owner(id)).cache)
                }
                repo.prefsStore.setActiveProfileId(a)
                if (code == 503) server.close()
            }
            repo.prefsStore.update { it.copy(useServerPrecomputed = true, forceOfflineVoice = true, vibrate = false, voiceVol = 0, cueVol = 0, breathVol = 0) }
            ActivityScenario.launch(ComponentActivity::class.java).use { host ->
                lateinit var v: AppViewModel
                host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
                await(v, "离线刷新结束") { !v.busy.value && v.error.value != null && v.devicePrefs.value.activeProfileId == a }
                if (interruption != null) interruptPlayback(v, interruption)
                else if (phase == "verify") verifyOffline(v) else {
                    playAndContinue(v, code, lostProfile) { visible.set(visible.get().filterNot { it == lostProfile }) }
                    val uploads = server!!.log.filter { it.path == "/api/mobile/sessions" }
                    assertEquals(if (code == 503 || lostProfile == a) 0 else 1, uploads.size)
                    if (lostProfile == b) {
                        assertEquals("grant-$a", uploads.single().grant)
                        assertTrue(org.json.JSONObject(uploads.single().body).getBoolean("completed"))
                    }
                }
            }
            if (interruption != null) {
                val requests = checkNotNull(server).log
                when (interruption) {
                    Interruption.PREVIOUS_DAY -> {
                        checkNotNull(server).close()
                        reopenPriorDay(repo)
                        assertEquals(1, requests.count { it.path == "/api/mobile/day-events" })
                        assertTrue(requests.none { it.path == "/api/mobile/sessions" })
                    }
                    Interruption.AFTER_ACK -> {
                        reopenAfterAck(repo, checkNotNull(server))
                        assertEquals(1, requests.count { it.path == "/api/mobile/sessions" })
                    }
                    Interruption.LEAVE_SUMMARY -> {
                        reopenAndSwitchBeforeLock()
                        assertEquals(1, requests.count { it.path == "/api/mobile/day-events" })
                        assertTrue(requests.none { it.path == "/api/mobile/sessions" })
                    }
                    Interruption.REOPEN_AND_PROCESS_CLEAR -> {
                        recoverAcrossActivityAndProcessClear(repo)
                        assertEquals(1, requests.count { it.path == "/api/mobile/day-events" })
                        assertEquals(1, requests.count { it.path == "/api/mobile/sessions" })
                    }
                    else -> {
                        saveInterruptedSummary(interruption == Interruption.LOCK_WITH_SYMPTOMS)
                        assertEquals(1, requests.count { it.path == "/api/mobile/day-events" })
                        assertTrue(requests.none { it.path == "/api/mobile/sessions" })
                    }
                }
            }
            if (code == 409 && phase == null) {
                // 常规套件也检查离线重建。先看撤回卡，避免开练检查主动恢复锁而掩盖缺失。
                server?.close()
                val reopened = YangXiaRepository(app)
                try {
                    assertTrue(runCatching { reopened.refreshAllProfilesAndToday() }.isFailure)
                    assertEquals(TodayGate.WITHDRAWN, ConsentLogic.gate(reopened.consents.value[a]?.required))
                    assertNull(reopened.consents.value[b]?.required)
                } finally {
                    reopened.quickJsProvider.close()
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
                    repo.clearFixture()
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

    private fun lockLogin(v: AppViewModel) {
        // 只损坏本用例的身份字段。正常的读取路径通知播放服务，不直接发送停止命令。
        val prefs = app.getSharedPreferences("yangxia_secure_prefs", Context.MODE_PRIVATE)
        check(prefs.edit().putString("identity", "broken-fixture").commit())
        assertTrue(v.repo.tokenStore.readState() is CredentialState.Locked)
    }

    private suspend fun interruptPlayback(v: AppViewModel, interruption: Interruption) {
        val first = v.repo.db.courseDao().getByRecordId("$a-1")!!
        val answers = DayAnswers(v.repo.requireDay(a).identity, safetyChecked = true)
        inst.runOnMainSync { v.startCourse(first, answers) }
        playing(v, first.courseRecordId)
        val active = bus.state.value
        assertEquals(v.creds.value!!.owner(a), active.originalOwner)
        assertTrue(active.startEventId.isNotBlank())
        if (interruption == Interruption.REOPEN_AND_PROCESS_CLEAR) return
        if (interruption == Interruption.PREVIOUS_DAY) {
            WorkoutPlaybackBus.togglePause(app)
            await(v, "暂停并保留同一断点") { bus.state.value.status == WorkoutPhaseStatus.PAUSED }
            return
        }
        if (interruption == Interruption.AFTER_ACK) {
            inst.runOnMainSync { v.finishWorkoutEarly() }
            await(v, "已停播并进入总结") { v.screen.value == AppScreen.SUMMARY && !foreground() }
            return
        }
        if (interruption == Interruption.LEAVE_SUMMARY) {
            inst.runOnMainSync { v.finishWorkoutEarly() }
            await(v, "正常结束后显示总结") { v.screen.value == AppScreen.SUMMARY && !foreground() && !v.busy.value }
            inst.runOnMainSync { v.discardSummary(checkNotNull(v.summaryFor(bus.state.value))) }
            await(v, "主动放弃总结返回今天页") { v.screen.value == AppScreen.TODAY && bus.state.value.status == WorkoutPhaseStatus.IDLE }
            return
        }
        lockLogin(v)
        await(v, "凭据失效后停止前台播放并显示总结") {
            v.screen.value == AppScreen.SUMMARY && v.lostKind.value == "storage" &&
                bus.state.value.status == WorkoutPhaseStatus.COMPLETED && !foreground()
        }
        val stopped = bus.state.value
        assertTrue(stopped.early && stopped.elapsedSec < active.plan!!.timeline.totalDuration)
        assertEquals(active.startEventId, stopped.startEventId)
        assertEquals(active.originalOwner, stopped.originalOwner)
        assertEquals("Asia/Shanghai", stopped.originalTimezone)
        assertNull(v.creds.value)
        assertTrue(v.repo.db.pendingSessionDao().listAll().isEmpty())
        if (interruption == Interruption.LOCK_WITH_SYMPTOMS) inst.runOnMainSync {
            val draft = checkNotNull(v.summaryFor(stopped))
            draft.note.value = "不可带回的样例备注"
            repeat(2) { v.recordSymptom(draft, "头晕") }
            // 不等本机写入完成就销毁 Activity，下一次打开仍必须能看到停止信号。
        }
    }

    /** 隔离包内仅回拨合成断点，故意保留可练缓存，验证即使同一编号也不能续播。 */
    private suspend fun reopenPriorDay(repo: YangXiaRepository) = withTimeout(30_000) {
        app.stopService(android.content.Intent(app, WorkoutPlaybackService::class.java))
        while (foreground()) delay(30)
        bus.resetToIdle()
        val store = repo.checkpointStore
        val paused = checkNotNull(store.load())
        assertTrue(paused.canResume)
        val earlier = Instant.parse(paused.record.startedAtIso).minusSeconds(3 * 86400L).toString()
        val original = paused.record.copy(startedAtIso = earlier)
        val time = checkNotNull(practiceTime(earlier, original.originalTimezone))
        store.clear(original.startEventId)
        store.saveSession(original, paused.progress)
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            lateinit var v: AppViewModel
            host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
            await(v, "隔日断点只进入原总结") { v.screen.value == AppScreen.SUMMARY && !v.busy.value }
            val state = bus.state.value
            assertTrue(state.early && state.status == WorkoutPhaseStatus.COMPLETED)
            assertEquals(original.startEventId, state.startEventId)
            assertEquals(earlier, state.startedAtIso)
            assertEquals(time.day.toString(), state.previousTrainingDate())
            assertNull(state.endedAtIso)
            assertFalse(foreground())
            host.onActivity {
                repeat(2) { v.submitSummary(emptyList(), "正好", "", emptyMap(), continueNextPart = true) }
            }
            await(v, "补存原课并回到今天") { v.screen.value == AppScreen.TODAY && !v.busy.value }
            assertNull(v.focusCourseId.value)
            assertNull(store.load())
            assertTrue(v.message.value.orEmpty().contains("原训练日 ${time.slot}"))
            assertFalse(v.message.value.orEmpty().contains("练后整理"))
            val saved = repo.db.pendingSessionDao().listAll().single()
            assertEquals(original.startEventId, saved.startEventId)
            assertEquals(earlier, saved.startedAt)
            assertEquals(false, saved.completed)
            assertFalse(org.json.JSONObject(saved.sessionJson).has("endedAt"))
        }
    }

    /** 真实写入和回执出队后，故意不走界面的清除回调。模拟次日已无昨天的 closedStartIds。 */
    private suspend fun reopenAfterAck(repo: YangXiaRepository, server: FakeServer) {
        val stopped = bus.state.value
        val owner = checkNotNull(stopped.originalOwner)
        repo.enqueueAndSyncSession(stopped.profileId, stopped.courseRecordId, stopped.courseSnapshotHash,
            stopped.courseJson, repo.json.encodeToString(stopped.plan!!.timeline), stopped.finishedIndices(),
            stopped.startedAtIso, checkNotNull(stopped.endedAtIso), emptyList(), "正好", "",
            startEventId = stopped.startEventId, originalOwner = owner)
        assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
        assertTrue(checkNotNull(repo.checkpointStore.load()).progress.sessionQueued)
        assertTrue(repo.savedWorkout(a, owner, stopped.startEventId))
        assertFalse(repo.savedWorkout(b, owner, stopped.startEventId))
        assertFalse(repo.savedWorkout(a, "another-grant", stopped.startEventId))
        server.close()
        val days = repo.db.dayDao()
        // 第一项已按原编号进入 Room、尚未来得及清理收件箱。第二项只来得及同步写入停止信号。
        val first = repo.symptomInbox.prepare(stopped, "疼痛").also(repo.symptomInbox::capture)
        days.add(checkNotNull(first.pending(days.cache(a))))
        val second = repo.symptomInbox.prepare(stopped, "头晕").also(repo.symptomInbox::capture)
        days.store(dayFixture(a, "a18", owner).cache)
        bus.resetToIdle()
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            lateinit var v: AppViewModel
            host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
            await(v, "已保存的总结不能因跨日重开") { v.screen.value == AppScreen.TODAY && !v.busy.value }
            assertNull(repo.checkpointStore.load())
            assertEquals(WorkoutPhaseStatus.IDLE, bus.state.value.status)
            repo.persistWorkoutSymptoms()
            val reports = days.list(owner)
            assertEquals(2, reports.size)
            assertEquals(setOf(first.id, second.id), reports.map { it.id }.toSet())
            assertTrue(reports.all { it.profileId == a && it.offline })
            assertEquals(setOf(Symptoms(pain = true), Symptoms(dizzy = true)),
                reports.map { dayJson.decodeFromString<DayEvent>(it.event).symptoms }.toSet())
            assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
        }
    }

    private fun launchFromDesktop() {
        val cmd = "am start -W -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -n ${app.packageName}/${MainActivity::class.java.name}"
        android.os.ParcelFileDescriptor.AutoCloseInputStream(inst.uiAutomation.executeShellCommand(cmd)).use { it.readBytes() }
    }

    private suspend fun recoverAcrossActivityAndProcessClear(repo: YangXiaRepository) = withTimeout(45_000) {
        val originalStartId = bus.state.value.startEventId
        assertTrue(originalStartId.isNotBlank() && foreground())

        // 1. 真实 MainActivity 重开与系统返回手势：回到进行中课程，侧滑返回只退桌面不销毁 Activity
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            lateinit var v: AppViewModel
            host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
            await(v, "重开回到进行中的跟练页") {
                v.screen.value == AppScreen.WORKOUT &&
                    bus.state.value.startEventId == originalStartId &&
                    bus.state.value.status == WorkoutPhaseStatus.PLAYING
            }
            host.onActivity {
                it.onBackPressedDispatcher.onBackPressed()
                assertFalse("跟练页返回手势不应 finish MainActivity", it.isFinishing)
            }
            repeat(100) {
                if (host.state == androidx.lifecycle.Lifecycle.State.CREATED) return@repeat
                delay(30)
            }
            assertEquals(androidx.lifecycle.Lifecycle.State.CREATED, host.state)
            assertEquals(AppScreen.WORKOUT, v.screen.value)
            assertEquals(WorkoutPhaseStatus.PLAYING, bus.state.value.status)
            assertTrue(foreground())

            launchFromDesktop()
            repeat(100) {
                if (host.state == androidx.lifecycle.Lifecycle.State.RESUMED) return@repeat
                delay(30)
            }
            assertEquals(androidx.lifecycle.Lifecycle.State.RESUMED, host.state)
            assertEquals(AppScreen.WORKOUT, v.screen.value)
            assertEquals(originalStartId, bus.state.value.startEventId)

            WorkoutPlaybackBus.togglePause(app)
            await(v, "暂停并刷新本机断点") { bus.state.value.status == WorkoutPhaseStatus.PAUSED }
        }

        // 2. 模拟后台进程被系统回收（停掉服务并重置内存总线，仅保留本机断点文件）
        app.stopService(android.content.Intent(app, WorkoutPlaybackService::class.java))
        repeat(100) {
            if (!foreground()) return@repeat
            delay(30)
        }
        assertFalse(foreground())
        bus.resetToIdle()
        assertNotNull(repo.checkpointStore.load())

        ActivityScenario.launch(MainActivity::class.java).use { host ->
            lateinit var v: AppViewModel
            host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
            await(v, "跨进程重开以暂停态恢复原课程") {
                v.screen.value == AppScreen.WORKOUT &&
                    bus.state.value.status == WorkoutPhaseStatus.PAUSED &&
                    bus.state.value.startEventId == originalStartId &&
                    foreground()
            }
            assertTrue(bus.state.value.elapsedSec > 0.15)
            v.finishWorkoutEarly()
            await(v, "结束跟练进入总结页") {
                v.screen.value == AppScreen.SUMMARY && !foreground() && !v.busy.value
            }
            host.onActivity {
                it.onBackPressedDispatcher.onBackPressed()
                assertFalse("总结页返回手势不应 finish MainActivity", it.isFinishing)
            }
            repeat(100) {
                if (host.state == androidx.lifecycle.Lifecycle.State.CREATED) return@repeat
                delay(30)
            }
            assertEquals(androidx.lifecycle.Lifecycle.State.CREATED, host.state)
            launchFromDesktop()
            repeat(100) {
                if (host.state == androidx.lifecycle.Lifecycle.State.RESUMED) return@repeat
                delay(30)
            }
            assertEquals(androidx.lifecycle.Lifecycle.State.RESUMED, host.state)
            assertEquals(AppScreen.SUMMARY, v.screen.value)
        }

        // 3. 未保存总结在进程回收后再次打开仍回到总结页，保存后才清理断点
        bus.resetToIdle()
        val endedAt = checkNotNull(repo.checkpointStore.load()?.progress?.endedAtIso)
        ActivityScenario.launch(MainActivity::class.java).use { host ->
            lateinit var v: AppViewModel
            host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
            await(v, "未保存总结重开继续显示") {
                v.screen.value == AppScreen.SUMMARY && !v.busy.value &&
                    bus.state.value.startEventId == originalStartId
            }
            assertEquals(endedAt, bus.state.value.endedAtIso)
            host.onActivity { v.submitSummary(emptyList(), "正好", "", emptyMap()) }
            await(v, "保存记录后返回今天页并清理断点") {
                v.screen.value == AppScreen.TODAY && !v.busy.value &&
                    bus.state.value.status == WorkoutPhaseStatus.IDLE
            }
            assertNull(repo.checkpointStore.load())
        }
    }

    private suspend fun reopenAndSwitchBeforeLock() {
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            lateinit var v: AppViewModel
            host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
            await(v, "正常重开") { v.screen.value == AppScreen.TODAY && !v.busy.value }
            host.onActivity { v.switchProfile(b) }
            await(v, "改看另一份档案") { v.devicePrefs.value.activeProfileId == b && !v.busy.value }
            lockLogin(v)
            await(v, "只显示受阻页") { v.screen.value == AppScreen.LOST && v.lostKind.value == "storage" }
            assertEquals(WorkoutPhaseStatus.IDLE, bus.state.value.status)
            assertTrue(v.repo.db.pendingSessionDao().listAll().isEmpty())
        }
    }

    // 销毁第一个 Activity 及其 ViewModel，保留进程内尚未保存的本次播放事实。
    private suspend fun saveInterruptedSummary(withSymptoms: Boolean) {
        val stopped = bus.state.value
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            lateinit var v: AppViewModel
            host.onActivity { v = ViewModelProvider(it)[AppViewModel::class.java] }
            await(v, "受阻状态下找回未保存的总结") { v.screen.value == AppScreen.SUMMARY && !v.busy.value }
            if (withSymptoms) {
                val row = withTimeout(5_000) { v.repo.db.dayDao().observePending(a).first { it.isNotEmpty() }.single() }
                assertEquals(stopped.originalOwner, row.owner)
                assertTrue(row.offline)
                val event = dayJson.decodeFromString<DayEvent>(row.event)
                assertEquals(Symptoms(dizzy = true), event.symptoms)
                assertEquals("今天不练", event.decision)
                assertEquals(blankDay().date, event.date)
            }
            host.onActivity {
                val draft = checkNotNull(v.summaryFor(stopped))
                if (withSymptoms) {
                    assertEquals(listOf("头晕"), draft.symptoms.toList())
                    assertEquals("", draft.note.value)
                    v.discardSummary(draft)
                    assertSame(draft, v.summaryFor(stopped))
                }
                repeat(2) { v.submitSummary(emptyList(), "正好", "", emptyMap(), continueNextPart = true, draft = draft) }
                if (withSymptoms) {
                    assertTrue(draft.submitting)
                    v.recordSymptom(draft, "疼痛")
                }
            }
            await(v, "仅保留本次记录并返回受阻页") {
                v.screen.value == AppScreen.LOST && v.lostKind.value == "storage" && !v.busy.value
            }
            val pending = v.repo.db.pendingSessionDao().listAll().single()
            assertEquals(a, pending.profileId)
            assertEquals("$a-1", pending.courseRecordId)
            assertEquals(stopped.startEventId, pending.startEventId)
            assertEquals(stopped.originalOwner, pending.owner)
            assertEquals(false, pending.completed)
            if (withSymptoms) {
                val saved = dayJson.parseToJsonElement(pending.sessionJson).jsonObject.getValue("symptoms")
                assertEquals(Symptoms(dizzy = true), dayJson.decodeFromJsonElement(Symptoms.serializer(), saved))
                val rows = v.repo.db.dayDao().list(pending.owner)
                assertEquals(2, rows.size)
                assertTrue(rows.all { it.profileId == a && it.offline })
                val events = rows.map { dayJson.decodeFromString<DayEvent>(it.event) }
                assertEquals(setOf(Symptoms(dizzy = true), Symptoms(pain = true)), events.map { it.symptoms }.toSet())
                assertTrue(events.all { it.decision == "今天不练" && it.courseRecordId == null })
                assertTrue(bus.state.value.reportedSymptoms.isEmpty())
            }
            val next = v.repo.db.courseDao().getByRecordId("$a-2")!!
            host.onActivity { v.startCourse(next) }
            assertEquals(AppScreen.LOST, v.screen.value)
            assertNull(v.focusCourseId.value)
            assertEquals(WorkoutPhaseStatus.IDLE, bus.state.value.status)
            assertNull(bus.pendingStartPayload)
            assertFalse(foreground())
        }
    }

    private suspend fun playAndContinue(v: AppViewModel, code: Int, lostProfile: String?, removeProfile: () -> Unit) {
        val first = v.repo.db.courseDao().getByRecordId("$a-1")!!
        val answers = DayAnswers(v.repo.requireDay(a).identity,safetyChecked=true)
        inst.runOnMainSync { v.startCourse(first,answers) }
        playing(v, "$a-1")
        await(v, "第一部分自然播完") { v.screen.value == AppScreen.SUMMARY && bus.state.value.status == WorkoutPhaseStatus.COMPLETED }
        assertEquals(bus.state.value.plan!!.timeline.events.indices.toList(), bus.state.value.playedEventIndices)
        val endedAt = checkNotNull(bus.state.value.endedAtIso)
        val started = checkNotNull(practiceTime(bus.state.value.startedAtIso, bus.state.value.originalTimezone)).slot
        assertEquals(endedAt, v.repo.checkpointStore.load()?.progress?.endedAtIso)
        val originalOwner = v.creds.value!!.owner(a)
        if (lostProfile != null) {
            val sets = sample.plannedPerItem().map { it.first }
            assertEquals(sets, v.summarySetsDone.value)
            removeProfile()
            inst.runOnMainSync { v.reconnect() }
            await(v, "名单刷新，练完页仍可保存") {
                !v.busy.value && v.creds.value?.grants?.keys == setOf(a, b) - lostProfile
            }
            assertEquals(AppScreen.SUMMARY, v.screen.value)
            assertEquals(sets, v.summarySetsDone.value)
        }
        inst.runOnMainSync { v.submitSummary(emptyList(), "正好", "", emptyMap(), continueNextPart = true) }
        if (lostProfile == a) {
            await(v, "失权后只保留原身份的记录") { !v.busy.value && v.screen.value == AppScreen.TODAY }
            val pending = v.repo.db.pendingSessionDao().listAll().single()
            assertEquals(a, pending.profileId)
            assertEquals(originalOwner, pending.owner)
            assertEquals(true, pending.completed)
            assertEquals(b, v.devicePrefs.value.activeProfileId)
            assertFalse(v.message.value.orEmpty().contains(started))
            assertTrue(v.summarySetsDone.value.isEmpty())
            assertTrue(v.repo.db.courseDao().listByProfile(a).isEmpty())
            assertEquals(WorkoutPhaseStatus.IDLE, bus.state.value.status)
        } else if (code == 200) {
            await(v, "同步成功但整天已作废") { !v.busy.value && v.screen.value == AppScreen.TODAY && !foreground() }
            assertEquals("原训练日 $started\n第 1 部分记录已保存并同步至服务端", v.message.value)
            assertTrue(v.repo.db.pendingSessionDao().listAll().isEmpty())
            assertTrue(v.repo.db.courseDao().listByProfile(a).none { it.status == "active" })
            assertEquals(2, v.repo.db.courseDao().listByProfile(b).count { it.status == "active" })
            assertEquals(WorkoutPhaseStatus.IDLE, bus.state.value.status)
            assertNull(bus.pendingStartPayload)
        } else if (code == 409) {
            await(v, "撤回停课") { !v.busy.value && v.screen.value == AppScreen.TODAY && !foreground() }
            assertEquals("已经撤回同意，第 1 部分记录留在本机。请回原档案核对授权，保留这台手机上的记录。", v.message.value)
            assertLocked(v)
        } else {
            await(v,"下一部分必须再核对") { !v.busy.value && v.screen.value == AppScreen.TODAY }
            assertEquals(WorkoutPhaseStatus.IDLE,bus.state.value.status)
            val queue = v.repo.db.pendingSessionDao().listAll()
            assertTrue(v.message.value.orEmpty().contains("原训练日 $started"))
            if (code == 201) {
                assertTrue(v.message.value.orEmpty().contains("第 1 部分记录已保存并同步至服务端"))
                assertTrue(queue.isEmpty())
            } else {
                assertTrue(v.message.value.orEmpty().contains("第 1 部分记录留在本机，还没同步"))
                assertEquals("$a-1", queue.single().courseRecordId)
                assertEquals(endedAt, org.json.JSONObject(queue.single().sessionJson).getString("endedAt"))
            }
            val next = v.repo.db.courseDao().getByRecordId("$a-2")!!
            inst.runOnMainSync { v.startCourse(next,answers) }
            playing(v, "$a-2")
        }
    }

    private suspend fun assertLocked(v: AppViewModel) {
        await(v, "撤回卡") { ConsentLogic.gate(v.activeConsent.value.first.required) == TodayGate.WITHDRAWN }
        val pending = v.repo.db.pendingSessionDao().listAll().single()
        assertEquals("$a-1", pending.courseRecordId)
        assertEquals("CONSENT_WITHDRAWN", pending.lastErrorCode)
        assertFalse(v.repo.consentAllows(a))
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
        val answers = DayAnswers(v.repo.requireDay(b).identity,safetyChecked=true)
        inst.runOnMainSync { v.startCourse(other,answers) }
        playing(v, "$b-1")
        assertEquals("CONSENT_WITHDRAWN", v.repo.db.pendingSessionDao().listAll().single().lastErrorCode)
    }
}
