package com.yangxia.app

import android.content.BroadcastReceiver
import android.app.Application
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.viewModelScope
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.ConsentFlowDeviceTest.FakeServer
import com.yangxia.app.data.GuideStop
import com.yangxia.app.data.PendingSafetyReport
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.*
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.player.*
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.CredentialState
import com.yangxia.app.storage.*
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import com.yangxia.app.ui.screens.ConditionChecks
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.ui.screens.guideIdentity
import com.yangxia.app.ui.screens.receiptText
import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.flow.takeWhile
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.*
import org.junit.runner.RunWith

/** 空隔离包、合成状态、回环服务。无真实账号，不请求任何告知写入。 */
@RunWith(AndroidJUnit4::class)
class DayFlowDeviceTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val id = "00000000-0000-4000-8000-00000000000d"
    private lateinit var repo: YangXiaRepository
    private lateinit var owner: String
    private var server: FakeServer? = null
    private var ownsData = false
    private val course by lazy {
        val env = DeliveryEnvelopeDto(profileId=id, course=CourseDto(id="c",name="样例"),
            checks=listOf(PreSessionCheckDto(kind="readiness")))
        CachedCourseEntity("row",id,"c","样例",1,1,"A",false,"hash",dayJson.encodeToString(env),null,"active",null,"t",batchId="batch")
    }

    private suspend fun setup(other: String? = null, handler: (ConsentFlowDeviceTest.Req) -> Pair<Int,String>) {
        Assume.assumeTrue(app.packageName != "com.yangxia.app")
        repo = YangXiaRepository(app)
        Assume.assumeTrue(repo.isEmptyFixture())
        ownsData = true
        val ids = listOfNotNull(id, other).toTypedArray()
        val srv = FakeServer { if (it.path == "/api/mobile/profiles") directory(*ids) else handler(it) }
            .also { server=it; it.identity.bound = if (other == null) id else null }
        val c = if (other == null) AuthCredentials(srv.url,"sample-token","mobile_bound",id,"样例",null).verified(id)
            else AuthCredentials(srv.url,"sample-token","mobile_account",null,null,"a").verified(*ids)
        owner = c.owner(id)
        repo.tokenStore.saveCredentials(c)
        repo.db.profileDao().upsert(CachedProfileEntity(id,"样例","a18","样例",true,false,null,null,"t"))
        repo.db.courseDao().upsertAll(listOf(course))
        repo.prefsStore.setLookOk(id,true)
        repo.db.dayDao().store(dayFixture(id,"a18",owner).cache)
    }

    @After fun clean() {
        server?.close()
        if (ownsData) RelaxTimerService.stop(app)
        if (ownsData) runBlocking {
            if (::owner.isInitialized) repo.prefsStore.holdCollection(id, owner, false)
            repo.clearFixture()
        }
        if (::repo.isInitialized) repo.quickJsProvider.close()
    }

    private suspend fun start(): String {
        var actual = ""
        repo.startChecked(course, DayAnswers(repo.requireDay(id).identity,safetyChecked=true)) { actual=it }
        check(actual.isNotEmpty())
        return actual
    }

    @Test fun localDayRetryClearsOnlyItsOwnFailureAndDoubleTapSavesOneReport() = runBlocking {
        val base = blankDay()
        val spec = dayFixture(id, "a18", "sample").spec
        val received = java.util.concurrent.CopyOnWriteArrayList<DayEvent>()
        setup { req ->
            when (req.path) {
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(base)}}"""
                "/api/mobile/day-events" -> {
                    val event = dayJson.decodeFromJsonElement(DayEvent.serializer(), dayJson.parseToJsonElement(req.body).jsonObject.getValue("event"))
                    received += event
                    val state = if (!event.symptoms.any) base else base.copy(blocked = true,
                        decision = "今天不练", symptoms = event.symptoms, pendingIds = listOf(event.id),
                        pendingDates = mapOf(event.id to event.date))
                    200 to """{"ok":true,"status":"accepted","activeCourseRecordIds":[],"canCollectDayEvents":true,
                        "profileVersion":${received.size + 2},"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
                }
                else -> 200 to "{}"
            }
        }
        val inst = InstrumentationRegistry.getInstrumentation()
        lateinit var vm: AppViewModel
        inst.runOnMainSync { vm = AppViewModel(app.applicationContext as Application, repo) }
        suspend fun waitFor(condition: () -> Boolean) = withTimeout(10_000) {
            while (vm.busy.value || !condition()) delay(20)
        }
        try {
            waitFor { vm.screen.value == AppScreen.TODAY && vm.dayScreen.value.view != null }
            val v = repo.requireDay(id)
            val unavailable = "样例暂时不能写入"
            val ordinary = DayEvent(v.date, decision = "照常")
            repo.db.dayDao().block(id, unavailable)
            inst.runOnMainSync { vm.saveDay(v, ordinary) }
            waitFor { vm.error.value == unavailable }
            Assert.assertTrue(received.isEmpty())
            repo.db.dayDao().store(v.cache)
            val retry = DayEvent(v.date, decision = "照常")
            inst.runOnMainSync { vm.saveDay(v, retry) }
            waitFor { vm.message.value == "已保存并同步" }
            Assert.assertNull(vm.error.value)
            Assert.assertEquals(listOf(retry), received)

            val now = repo.requireDay(id)
            val stop = DayEvent(now.date, Symptoms(dizzy = true), decision = "今天不练", pending = true)
            var callbacks = 0
            repo.db.dayDao().block(id, unavailable)
            inst.runOnMainSync { vm.appendSafety(now, stop) { callbacks++ } }
            waitFor { vm.error.value == unavailable }
            Assert.assertEquals(0, callbacks)
            repo.db.dayDao().store(now.cache)
            // 另一操作的成功不能抹掉不适报告的失败提示。
            inst.runOnMainSync { vm.saveDay(now, DayEvent(now.date, decision = "照常")) }
            waitFor { received.size == 2 && vm.message.value == "已保存并同步" }
            Assert.assertEquals(unavailable, vm.error.value)
            inst.runOnMainSync { repeat(2) { vm.appendSafety(now, stop) { callbacks++ } } }
            waitFor { received.size >= 3 && vm.message.value == "已保存并同步" }
            Assert.assertNull(vm.error.value)
            Assert.assertEquals(1, callbacks)
            Assert.assertEquals(listOf(stop), received.filter { it.symptoms.any })
            Assert.assertTrue(repo.requireDay(id).state.cannotStart)
        } finally {
            inst.runOnMainSync { vm.viewModelScope.cancel() }
        }
    }

    @Test fun manualUploadThenAutomaticSafetyOnlyDoesNotReuseTheFirstCount() = runBlocking {
        val base = blankDay()
        val spec = dayFixture(id, "a18", "sample").spec
        val ordinary = DayEvent(base.date, decision = "照常")
        val sport = DayEvent(base.date, Symptoms(pain = true), schema = ACTIVITY_FORMAT, category = "散步", minutes = 10)
        val locked = base.copy(blocked = true, symptoms = sport.symptoms, decision = "今天不练")
        val version = AtomicLong(2)
        setup { req ->
            when (req.path) {
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(base)}}"""
                "/api/mobile/day-events" -> {
                    val partial = sport.id in req.body
                    200 to """{"ok":true,"status":"accepted","safetyOnly":$partial,"activeCourseRecordIds":[],"canCollectDayEvents":true,
                        "profileVersion":${version.incrementAndGet()},"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(if (partial) locked else base)}}"""
                }
                else -> 200 to "{}"
            }
        }
        val inst = InstrumentationRegistry.getInstrumentation()
        lateinit var vm: AppViewModel
        inst.runOnMainSync { vm = AppViewModel(app.applicationContext as Application, repo) }
        try {
            withTimeout(10_000) { while (vm.busy.value || vm.dayScreen.value.view == null) delay(20) }
            repo.db.dayDao().add(PendingDay(ordinary.id, id, owner, ordinary.wire().toString(), 1L, true))
            inst.runOnMainSync { vm.syncPendingNow() }
            withTimeout(10_000) { while (vm.uploadCount.value == null || vm.busy.value) delay(20) }
            Assert.assertEquals(1, vm.uploadCount.value!!.days)
            val before = repo.requireDay(id)
            inst.runOnMainSync { vm.saveDay(before, sport) }
            withTimeout(10_000) {
                while (repo.receipts.value.none { it.eventId == sport.id } || vm.message.value == "已经记在本机，联网后同步。") delay(20)
            }
            Assert.assertNull(vm.uploadCount.value)
            Assert.assertNull(vm.message.value)
            Assert.assertTrue(repo.receipts.value.single().safetyOnly)
            Assert.assertTrue(receiptText(repo.receipts.value, id, owner).orEmpty().contains("没计入"))
        } finally {
            inst.runOnMainSync { vm.viewModelScope.cancel() }
        }
    }

    @Test fun safetyOnlyIsNotSuccessAndStaysVisibleAfterAnotherUpload() = runBlocking {
        val base = blankDay()
        val spec = dayFixture(id, "a18", "sample").spec
        val sport = DayEvent(base.date, Symptoms(pain = true), schema = ACTIVITY_FORMAT, category = "散步", minutes = 10)
        val locked = base.copy(blocked = true, symptoms = sport.symptoms, decision = "今天不练")
        val other = DayEvent(base.date, Symptoms(pain = true), decision = "今天不练")
        val version = AtomicLong(2)
        setup { req ->
            when (req.path) {
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(base)}}"""
                "/api/mobile/day-events" -> {
                    val onlySafety = sport.id in req.body || "mixed-sport" in req.body
                    200 to """{"ok":true,"status":"accepted","safetyOnly":$onlySafety,"activeCourseRecordIds":[],"canCollectDayEvents":true,
                        "profileVersion":${version.incrementAndGet()},"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(locked)}}"""
                }
                else -> 200 to "{}"
            }
        }
        val inst = InstrumentationRegistry.getInstrumentation()
        lateinit var vm: AppViewModel
        inst.runOnMainSync { vm = AppViewModel(app.applicationContext as Application, repo) }
        try {
            withTimeout(10_000) { while (vm.busy.value || vm.dayScreen.value.view == null) delay(20) }
            val before = repo.requireDay(id)
            inst.runOnMainSync { vm.saveDay(before, sport) }
            withTimeout(10_000) {
                while (repo.receipts.value.none { it.eventId == sport.id } || vm.message.value == "已经记在本机，联网后同步。") delay(20)
            }
            Assert.assertNotEquals("已保存并同步", vm.message.value)
            Assert.assertTrue(repo.receipts.value.single().safetyOnly)
            repo.db.dayDao().add(PendingDay(other.id, id, owner, other.wire().toString(), 1L, true))
            val next = repo.flushPendingSessions()
            Assert.assertEquals(other.id, next.receipts.single().eventId)
            Assert.assertFalse(next.receipts.single().safetyOnly)
            val text = checkNotNull(receiptText(repo.receipts.value, id, owner))
            Assert.assertTrue(text.contains("只收到不适记录") && text.contains("没计入"))
            Assert.assertFalse(text.contains("已保存并同步") || text.contains("共 2 条"))
            Assert.assertEquals(1, repo.receipts.value.count { it.eventId == sport.id })
            Assert.assertTrue(repo.requireDay(id).state.cannotStart)
            // 后续同一批既有完整记录也有只收不适。条数不能跨批累加，也不能把活动算作已记。
            listOf(other.copy(id = "mixed-ordinary"), sport.copy(id = "mixed-sport")).forEachIndexed { n, event ->
                repo.db.dayDao().add(PendingDay(event.id, id, owner, event.wire().toString(), n + 2L, true))
            }
            inst.runOnMainSync { vm.syncPendingNow() }
            withTimeout(10_000) { while (vm.uploadCount.value == null || vm.busy.value) delay(20) }
            val count = checkNotNull(vm.uploadCount.value)
            Assert.assertEquals("本次同步已收到 1 条当天记录。", count.forOwner(id, owner))
            Assert.assertNull(count.forOwner(id, "$owner-new"))
            Assert.assertTrue(repo.receipts.value.single { it.eventId == "mixed-sport" }.safetyOnly)
            Assert.assertTrue(checkNotNull(receiptText(repo.receipts.value, id, owner)).contains("没计入"))
            Assert.assertNull(vm.message.value)
            Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        } finally {
            inst.runOnMainSync { vm.viewModelScope.cancel() }
        }
    }

    @Test fun lateSafetyAnswerRetainsItsOriginalIdAndRejectsForeignOrNonSafetyRecords() = runBlocking {
        setup { error("本机补存不需要联网") }
        val cache = repo.requireDay(id).cache
        suspend fun inZone(zone: String): DayView {
            val date = java.time.LocalDate.now(java.time.ZoneId.of(zone)).toString()
            repo.db.dayDao().store(cache.copy(timezone = zone, state = dayJson.encodeToString(blankDay().copy(date = date))))
            return repo.requireDay(id)
        }
        val before = inZone("Etc/GMT+12")
        val choice = DaySelection(setOf("pain"), null, "A")
        val held = checkNotNull(PendingSafetyReport.capture(before, choice))
        Assert.assertNull(PendingSafetyReport.capture(before, DayEvent(before.date, decision = "照常")))
        Assert.assertNull(PendingSafetyReport.capture(before, choice.copy(yes = emptySet())))
        val after = inZone("Pacific/Kiritimati")
        Assert.assertTrue(before.date < after.date)
        Assert.assertTrue(runCatching { repo.recordHeldSafety(after, held) { false } }.isFailure)
        for (other in listOf(before.copy(cache = before.cache.copy(owner = "other")),
            before.copy(cache = before.cache.copy(profileId = "other")),
            before.copy(state = before.state.copy(date = "2000-01-01")))) {
            val wrong = checkNotNull(PendingSafetyReport.capture(other, choice))
            Assert.assertTrue(runCatching { repo.recordHeldSafety(after, wrong) { true } }.isFailure)
        }
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        repeat(2) { repo.recordHeldSafety(after, held) { true } }
        val row = repo.db.dayDao().list(owner).single()
        val saved = dayJson.decodeFromString<DayEvent>(row.event)
        Assert.assertEquals(choice.id, row.id)
        Assert.assertTrue(saved.symptoms.pain && saved.pending == true && saved.date == before.date)
        Assert.assertEquals(before.date, repo.requireDay(id).state.pendingDates[row.id])
    }

    @Test fun lateGuidePainKeepsTheOriginalDayAndNeedsReview() = lateGuideStop(Symptoms(pain = true))
    @Test fun lateGuideChestStillNeedsMedicalReviewAfterCheckingTheReport() = lateGuideStop(Symptoms(chest = true))

    private fun lateGuideStop(symptoms: Symptoms) = runBlocking {
        setup { error("本机补存不需要联网") }
        val cache = repo.requireDay(id).cache
        // 以两个合成档案时区跨过午夜，不改手机时间。同一归属在原日期失败，换日后仍能核对原件。
        suspend fun inZone(zone: String): DayView {
            val day = java.time.LocalDate.now(java.time.ZoneId.of(zone)).toString()
            repo.db.dayDao().store(cache.copy(timezone = zone, state = dayJson.encodeToString(blankDay().copy(date = day))))
            return repo.requireDay(id)
        }
        val before = inZone("Etc/GMT+12")
        val writes = DayWrites()
        val stop = GuideStop(before, symptoms)
        writes.guideStops[before.guideIdentity] = stop
        repo.db.dayDao().block(id, "模拟本机暂时写不进去")
        Assert.assertTrue(runCatching { repo.recordDay(before, stop.event) }.isFailure)
        val after = inZone("Pacific/Kiritimati")
        Assert.assertTrue(before.date < after.date)
        Assert.assertSame(stop, writes.guideStops[after.guideIdentity])
        suspend fun retry(original: GuideStop) = repo.recordHeldGuideStop(after, original) {
            writes.guideStops[after.guideIdentity] === original
        }
        Assert.assertTrue(runCatching { repo.recordDay(after, stop.event) }.isFailure)
        Assert.assertTrue(runCatching { retry(GuideStop(before, symptoms)) }.isFailure)
        for (other in listOf(
            before.copy(cache = before.cache.copy(owner = "other")),
            before.copy(cache = before.cache.copy(profileId = "other")),
            before.copy(state = before.state.copy(date = "2000-01-01")),
        )) {
            val invalid = GuideStop(other, symptoms)
            writes.guideStops[after.guideIdentity] = invalid
            Assert.assertTrue(runCatching { retry(invalid) }.isFailure)
        }
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        writes.guideStops[after.guideIdentity] = stop
        repeat(2) { retry(stop) }
        val row = repo.db.dayDao().list(owner).single()
        Assert.assertTrue(row.offline && row.profileId == id && row.id == stop.event.id)
        Assert.assertEquals(stop.event, dayJson.decodeFromString<DayEvent>(row.event))
        val pending = repo.requireDay(id)
        Assert.assertEquals(listOf(row.id), pending.state.pendingIds)
        Assert.assertEquals(before.date, pending.state.pendingDates[row.id])
        Assert.assertFalse(pending.state.symptoms.any)
        Assert.assertTrue(pending.state.cannotRelax)
        repo.recordDay(pending, DayEvent(after.date, decision = "照常", priorId = row.id,
            priorDate = before.date, checkedIds = listOf(row.id)))
        val checked = repo.requireDay(id).state
        Assert.assertTrue(checked.pendingIds.isEmpty())
        Assert.assertEquals(if (symptoms.chest) listOf(row.id) else emptyList(), checked.medicalIds)
        Assert.assertEquals(symptoms.chest, checked.cannotStart)
    }

    @Test fun finishOnlyTheStartedWalkAndKeepBothTheMainLessonAndEveningWalk() = runBlocking {
        val base = blankDay()
        val lunch = Assignment("noon", base.date, "recovery", relaxId="lunch", start="12:00", end="12:30")
        val main = Assignment("class", base.date, "formal", "A", "batch", start="17:00", end="18:00")
        val late = Assignment("evening", base.date, "recovery", relaxId="walk", start="20:00", end="20:30")
        val plan = PlanCalendar(true, false, listOf(lunch, main, late), templateHash="sample", pilot=true)
        val options = listOf(Relax("lunch","午餐后散步","样例",900), Relax("walk","晚餐后散步","样例",900))
        val spec = dayFixture(id,"a18","sample").spec.copy(relax=options, schedule=CalendarRules("样例",
            listOf("lunch", "walk"), listOf("lunch", "walk"), options, guideVariants=listOf("")))
        setup { req ->
            if (req.path != "/api/mobile/day-events") 200 to "{}" else {
                val command = org.json.JSONObject(req.body).getJSONObject("activityAction")
                val start = command.getString("action") == "start"
                val updated = lunch.copy(activityState=if (start) "started" else "skipped")
                val state = base.copy(calendar=plan.copy(assignments=listOf(updated, main, late)))
                200 to """{"ok":true,"status":"accepted","profileVersion":${if (start) 2 else 3},
                    "activeCourseRecordIds":["row"],"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(state)}}"""
            }
        }
        val cache = repo.requireDay(id).cache
        repo.db.dayDao().store(cache.copy(spec=dayJson.encodeToString(spec), state=dayJson.encodeToString(base.copy(calendar=plan))))
        val before = repo.requireDay(id)
        val started = repo.activityAction(before, lunch, "start")
        Assert.assertNull(started.recoveryLesson(late.id))
        Assert.assertTrue(runCatching { repo.activityAction(before, lunch, "skip") }.isFailure)
        repo.activityAction(started, started.state.appointments.first(), "skip")
        val fresh = repo.requireDay(id)
        Assert.assertEquals(listOf(lunch.copy(activityState="skipped"), main, late), fresh.state.appointments)
        Assert.assertNull(fresh.recoveryLesson(lunch.id))
        Assert.assertNotNull(fresh.recoveryLesson(late.id))
        Assert.assertTrue(fresh.state.starts.isEmpty() && fresh.state.appointments.none { it.completed })
        val calls = server!!.log.filter { it.path == "/api/mobile/day-events" }.map {
            val cmd = org.json.JSONObject(it.body).getJSONObject("activityAction")
            Triple(cmd.getString("assignmentId"), cmd.getString("action"), cmd.getInt("expectedVersion"))
        }
        Assert.assertEquals(listOf(Triple("noon", "start", 1), Triple("noon", "skip", 2)), calls)
    }

    @Test fun failedEveningSaveClearsSyncedLunchAndRetriesOriginalEvent() = eveningFailure()
    @Test fun failedEveningSaveClearsPendingLunchEvenWhenItsReceiptArrives() = eveningFailure(pending = true)
    @Test fun failedEveningStartClearsSyncedLunch() = eveningFailure(action = "start")
    @Test fun failedEveningSkipClearsSyncedLunch() = eveningFailure(action = "skip")

    private fun eveningFailure(pending: Boolean = false, action: String? = null) = runBlocking {
        val base = blankDay()
        val noon = Assignment("00000000-0000-4000-8000-000000000011", base.date, "recovery",
            relaxId = "lunch", start = "12:00", end = "12:30")
        val night = Assignment("00000000-0000-4000-8000-000000000012", base.date, "recovery",
            relaxId = "walk", start = "20:00", end = "20:30")
        val plan = PlanCalendar(true, false, listOf(noon, night), templateHash = "sample", pilot = true)
        val options = listOf(Relax("lunch", "午餐后散步", "样例", 900), Relax("walk", "晚餐后散步", "样例", 1200))
        val spec = dayFixture(id, "a18", "sample").spec.copy(relax = options,
            schedule = CalendarRules("样例", listOf("lunch", "walk"), guideVariants = listOf("")))
        val lunch = DayEvent(base.date, decision = "照常", recoveryAssignmentId = noon.id)
        val evening = DayEvent(base.date, decision = "照常", recoveryAssignmentId = night.id)
        val releaseLunch = CountDownLatch(if (pending) 1 else 0)
        setup { req ->
            when {
                req.path == "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(base.copy(calendar = plan))}}"""
                req.path != "/api/mobile/day-events" -> 200 to "{}"
                "activityAction" in req.body -> 503 to "{}"
                else -> {
                    val first = lunch.id in req.body
                    if (first) check(releaseLunch.await(20, TimeUnit.SECONDS))
                    val slots = listOf(noon.copy(completed = true), night.copy(completed = !first))
                    val state = base.copy(calendar = plan.copy(assignments = slots))
                    200 to """{"ok":true,"status":"accepted","profileVersion":${if (first) 3 else 4},
                        "activeCourseRecordIds":[],"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                        "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(state)}}"""
                }
            }
        }
        fun calls() = server!!.log.filter { it.path == "/api/mobile/day-events" }.map { org.json.JSONObject(it.body) }
        val inst = InstrumentationRegistry.getInstrumentation()
        lateinit var vm: AppViewModel
        inst.runOnMainSync { vm = AppViewModel(app.applicationContext as Application, repo) }
        suspend fun waitFor(condition: () -> Boolean) = withTimeout(10_000) {
            while (vm.busy.value || !condition()) delay(20)
        }
        try {
            waitFor { vm.screen.value == AppScreen.TODAY && vm.dayScreen.value.view?.state?.appointments == listOf(noon, night) }
            val before = repo.requireDay(id)
            inst.runOnMainSync { vm.saveDay(before, lunch) }
            val previous = if (pending) "已经记在本机，联网后同步。" else "已保存并同步"
            waitFor { vm.message.value == previous && calls().isNotEmpty() }
            Assert.assertEquals(lunch.id, calls().single().getJSONObject("event").getString("id"))
            val current = repo.requireDay(id)
            Assert.assertEquals(before.identity, current.identity)
            Assert.assertEquals(listOf(noon.copy(completed = true), night), current.state.appointments)
            if (action != null) {
                kotlinx.coroutines.withContext(Dispatchers.Main) {
                    vm.dayWrites.request(current, night, "未核实", starting = action == "start") {
                        vm.activityAction(current, night, action)
                    }
                    Assert.assertNotNull(vm.dayWrites.checkFor(current, night))
                    Assert.assertEquals(if (action == "start") night else null, vm.dayWrites.pendingStart(current))
                }
                Assert.assertNull(vm.message.value)
                Assert.assertEquals(2, calls().size)
                val command = calls().last().getJSONObject("activityAction")
                Assert.assertEquals(night.id, command.getString("assignmentId"))
                Assert.assertEquals(action, command.getString("action"))
                val cached = repo.requireDay(id)
                if (action == "start") {
                    Assert.assertEquals(night, DayWrites().pendingStart(cached))
                    Assert.assertEquals(current.state, cached.state.copy(calendar = cached.state.calendar?.copy(pendingStartId = null)))
                    Assert.assertTrue(runCatching { repo.recordDay(cached, evening) }.isFailure)
                    Assert.assertEquals(2, calls().size)
                } else Assert.assertEquals(current.state, cached.state)
            } else {
                // 同一档案日，沿用午间完成前的旧页面。仓库必须拒绝这次过期提交，保留晚间原编号。
                inst.runOnMainSync { vm.saveDay(before, evening) }
                waitFor { vm.error.value == "当天安排或限制已变，请重新核对" }
                Assert.assertNull(vm.message.value)
                Assert.assertEquals(1, calls().size)
                Assert.assertEquals(if (pending) setOf(noon.id) else emptySet<String>(), repo.requireDay(id).pendingActivityIds)
                releaseLunch.countDown()
                waitFor { repo.receipts.value.any { it.eventId == lunch.id } && vm.dayScreen.value.view?.queued == 0 }
                val fresh = repo.requireDay(id)
                val retry = checkNotNull(vm.dayWrites.failedFor(fresh, night))
                Assert.assertEquals(evening, retry)
                Assert.assertTrue(vm.dayWrites.canRetry(fresh, night, retry))
                Assert.assertNull(vm.message.value)
                inst.runOnMainSync { vm.saveDay(fresh, retry) }
                waitFor { vm.message.value == "已保存并同步" && repo.receipts.value.any { it.eventId == evening.id } }
                Assert.assertNull(vm.error.value)
                Assert.assertNull(vm.dayWrites.failedFor(fresh, night))
                Assert.assertEquals(listOf(lunch.id, evening.id), calls().map { it.getJSONObject("event").getString("id") })
                Assert.assertEquals(listOf(noon.copy(completed = true), night.copy(completed = true)), repo.requireDay(id).state.appointments)
            }
        } finally {
            releaseLunch.countDown()
            inst.runOnMainSync { vm.viewModelScope.cancel() }
        }
    }

    @Test fun todayDuringStartCannotClearTheRestartGuardUntilAReadAfterFailure() = runBlocking {
        val base = blankDay()
        val noon = Assignment("noon", base.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val night = Assignment("night", base.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        val state = base.copy(calendar = PlanCalendar(true, false, listOf(noon, night), templateHash = "sample", pilot = true))
        val spec = dayFixture(id, "a18", "sample").spec.copy(
            relax = listOf(Relax("lunch", "午餐后散步", "样例", 900), Relax("walk", "晚餐后散步", "样例", 1200)),
            schedule = CalendarRules("样例", listOf("lunch", "walk"), guideVariants = listOf("")))
        val received = CountDownLatch(1)
        val release = CountDownLatch(1)
        setup { req ->
            when (req.path) {
                "/api/mobile/day-events" -> {
                    val command = org.json.JSONObject(req.body).getJSONObject("activityAction")
                    check(command.getString("assignmentId") == noon.id && command.getString("action") == "start")
                    received.countDown()
                    check(release.await(20, TimeUnit.SECONDS))
                    503 to "{}"
                }
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":1},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(state)}}"""
                else -> 200 to "{}"
            }
        }
        val cache = repo.requireDay(id).cache
        repo.db.dayDao().store(cache.copy(spec = dayJson.encodeToString(spec), state = dayJson.encodeToString(state)))
        val original = repo.requireDay(id)
        val post = async(Dispatchers.IO) { runCatching { repo.activityAction(original, noon, "start") } }
        try {
            Assert.assertTrue(received.await(10, TimeUnit.SECONDS))
            // POST 还在途，刷新拿到的仍是“未开始”。不能用它清除本机的待核编号。
            repo.refreshTodayForProfile(id)
            Assert.assertFalse(post.isCompleted)
            Assert.assertEquals(noon, DayWrites().pendingStart(repo.requireDay(id)))
        } finally {
            release.countDown()
        }
        Assert.assertTrue(post.await().exceptionOrNull() is ApiHttpException)
        val restarted = DayWrites()
        val held = repo.requireDay(id)
        Assert.assertEquals(noon.id, held.state.calendar?.pendingStartId)
        Assert.assertEquals(noon, restarted.pendingStart(held))
        val evening = DayEvent(base.date, decision = "照常", recoveryAssignmentId = night.id)
        Assert.assertTrue(runCatching { repo.recordDay(held, evening) }.isFailure)
        Assert.assertEquals(0, repo.requireDay(id).queued)
        repo.refreshTodayForProfile(id)
        val verified = repo.requireDay(id)
        Assert.assertNull(verified.state.calendar?.pendingStartId)
        Assert.assertNull(restarted.pendingStart(verified))
        Assert.assertNotNull(verified.recoveryLesson(night.id))
        Assert.assertEquals(2, server!!.log.count { it.path == "/api/mobile/today" })
        Assert.assertEquals(1, server!!.log.count { it.path == "/api/mobile/day-events" })
    }

    @Test fun earlierUploadDoesNotAcknowledgeFailedEveningRequestUntilFreshToday() = runBlocking {
        val base = blankDay()
        val noon = Assignment("mid", base.date, "recovery", relaxId = "lunch", start = "12:00", end = "12:30")
        val night = Assignment("late", base.date, "recovery", relaxId = "walk", start = "20:00", end = "20:30")
        val plan = PlanCalendar(true, false, listOf(noon, night), templateHash = "sample", pilot = true)
        val options = listOf(Relax("lunch", "午餐后散步", "样例", 900), Relax("walk", "晚餐后散步", "样例", 1200))
        val spec = dayFixture(id,"a18","sample").spec.copy(relax = options,
            schedule = CalendarRules("样例", listOf("lunch", "walk"), guideVariants = listOf("")))
        val afterLunch = base.copy(calendar = plan.copy(assignments = listOf(noon.copy(completed = true), night)))
        setup { req ->
            when (req.path) {
                // 纯活动日没有主课。虚构有效主课会先触发缺件重读，无法模拟晚间请求失联。
                "/api/mobile/day-events" -> if (req.body.contains("activityAction")) 503 to "{}"
                else 200 to """{"ok":true,"status":"accepted","profileVersion":2,
                    "activeCourseRecordIds":[],"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(afterLunch)}}"""
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(afterLunch)}}"""
                else -> 200 to "{}"
            }
        }
        val cache = repo.requireDay(id).cache
        repo.db.dayDao().store(cache.copy(spec = dayJson.encodeToString(spec), state = dayJson.encodeToString(base.copy(calendar = plan))))
        repo.recordDay(repo.requireDay(id), DayEvent(base.date, decision = "照常", recoveryAssignmentId = noon.id))
        val original = repo.requireDay(id)
        Assert.assertEquals(1, original.queued)
        val writes = com.yangxia.app.ui.screens.DayWrites()
        writes.request(original, night, "未核实") { repo.activityAction(original, night, "skip") }
        val saved = repo.requireDay(id)
        Assert.assertEquals(0, saved.queued)
        Assert.assertTrue(saved.cache.elapsedAtSync > original.cache.elapsedAtSync)
        Assert.assertNotNull(writes.checkFor(saved, night))
        val calls = server!!.log.filter { it.path == "/api/mobile/day-events" }.map { org.json.JSONObject(it.body) }
        Assert.assertEquals(2, calls.size)
        Assert.assertEquals("mid", calls.first().getJSONObject("event").getString("recoveryAssignmentId"))
        val attempted = calls.last().getJSONObject("activityAction")
        Assert.assertEquals("late", attempted.getString("assignmentId"))
        Assert.assertEquals("skip", attempted.getString("action"))
        Assert.assertEquals(2, attempted.getInt("expectedVersion"))
        Assert.assertEquals(0, server!!.log.count { it.path == "/api/mobile/today" })
        val requested = writes.awaitingReadback()
        val read = com.yangxia.app.data.TodayRefresh()
        repo.refreshTodayForProfile(id, feedback = read)
        writes.acceptReadback(requested, checkNotNull(read.verifiedDay))
        Assert.assertNull(writes.checkFor(repo.requireDay(id), night))
        Assert.assertEquals(1, server!!.log.count { it.path == "/api/mobile/today" })
        Assert.assertEquals(1, server!!.log.count { it.path == "/api/mobile/day-events" && it.body.contains("activityAction") })
    }

    @Test fun handoffLocksCachedLessonUntilFullCalendarReadBack() = runBlocking {
        val base = blankDay()
        val lesson = Assignment("original", base.date, "formal", "A", "batch", start="17:00", end="18:00")
        val plan = PlanCalendar(true, false, listOf(lesson), templateHash="sample", pilot=true)
        val before = base.copy(calendar=plan)
        val after = base.copy(calendar=plan.copy(assignments=emptyList()))
        val spec = dayFixture(id,"a18","sample").spec
        setup { req ->
            when (req.path) {
                "/api/mobile/day-events" -> 200 to """{"ok":true,"status":"accepted","profileVersion":1,
                    "activeCourseRecordIds":["row"],"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(before)}}"""
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(after)}}"""
                else -> 200 to "{}"
            }
        }
        val cache = repo.requireDay(id).cache
        repo.db.dayDao().store(cache.copy(state=dayJson.encodeToString(before)))
        repo.activityAction(repo.requireDay(id), lesson, "handoff")
        val waiting = repo.requireDay(id)
        Assert.assertTrue(waiting.state.cannotStart && waiting.state.calendar?.pendingChange == true)
        Assert.assertFalse(repo.checkCalendar(id))
        val request = server!!.log.single { it.path == "/api/mobile/day-events" }
        Assert.assertEquals("grant-$id", request.grant)
        Assert.assertTrue(request.body.contains("handoff") && request.body.contains("original"))
        repo.refreshTodayForProfile(id)
        val fresh = repo.requireDay(id)
        Assert.assertFalse(fresh.state.needsSync)
        Assert.assertTrue(fresh.state.appointments.isEmpty())
    }

    @Test fun pollPauseKeepsQueuedWarmupAndRecoveryButRejectsOldStart() = runBlocking {
        val profile = blankDay()
        val lesson = Assignment("formal",profile.date,"formal","A","batch",start="08:00",end="08:30")
        val recovery = Assignment("recovery",profile.date,"recovery",relaxId="lunch",start="12:15",end="12:30")
        val calendar = PlanCalendar(true,false,listOf(lesson,recovery),templateHash="sample")
        val data = dayFixture(id,"a18","fixture")
        val spec = data.spec.copy(schedule=CalendarRules("样例", listOf("lunch"), listOf("lunch"),
            listOf(Relax("lunch","样例","样例",900)), guideVariants=listOf("")))
        val paused = profile.copy(calendar=calendar.copy(assignments=emptyList(),paused=true,pauseId="p"))
        setup { req ->
            when (req.path) {
                "/api/mobile/profiles/$id/version" -> 200 to """{"version":2,"templateHash":"sample"}"""
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(paused)}}"""
                else -> 200 to "{}"
            }
        }
        val old = repo.requireDay(id)
        repo.db.dayDao().store(old.cache.copy(spec=dayJson.encodeToString(spec), state=dayJson.encodeToString(profile.copy(calendar=calendar))))
        val view = repo.requireDay(id)
        val first = view.guideEvent(course,"warmup")
        repo.recordDay(view,first)
        val current = repo.requireDay(id)
        val second = DayEvent(current.date, decision="照常",recoveryAssignmentId=recovery.id)
        repo.recordDay(current,second)
        Assert.assertNull(repo.requireDay(id).recoveryLesson(recovery.id))
        Assert.assertTrue(repo.checkCalendar(id))
        Assert.assertTrue(repo.requireDay(id).state.paused)
        val answer = DayAnswers(view.identity, safetyChecked=true, warmup={true})
        Assert.assertTrue(runCatching { repo.startChecked(course,answer) {} }.isFailure)
        Assert.assertEquals(setOf(first.id,second.id),repo.db.dayDao().list(owner).map { it.id }.toSet())
        Assert.assertTrue(server!!.log.none { it.path == "/api/mobile/day-events" })
        Assert.assertEquals("grant-$id",server!!.log.single { it.path.endsWith("/version") }.grant)
    }

    @Test fun sameVersionAfterMidnightFetchesPreviouslyHeldCourse() = runBlocking {
        val base = blankDay()
        val prior = java.time.LocalDate.parse(base.date).minusDays(1).toString()
        val cal = PlanCalendar(false, false, emptyList(), templateHash = "sample", weekStart = base.date)
        val spec = dayFixture(id,"a18","fixture").spec
        val row = """{"id":"ready","batchId":"released","day":"A","week":1,"snapshotHash":"released","envelope":${course.envelopeJson}}"""
        setup { req ->
            when (req.path) {
                "/api/mobile/profiles/$id/version" -> 200 to """{"version":3,"templateHash":"sample","date":"${base.date}"}"""
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":3,"week":1},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}","activeCourses":[$row],
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(base.copy(calendar=cal))}}"""
                else -> 200 to "{}"
            }
        }
        val cache = repo.requireDay(id).cache
        repo.db.courseDao().deleteAllActiveForProfile(id)
        repo.db.dayDao().store(cache.copy(version=3, state=dayJson.encodeToString(base.copy(date=prior, calendar=cal))))
        Assert.assertTrue(repo.checkCalendar(id))
        val released = checkNotNull(repo.db.courseDao().getByRecordId("ready"))
        Assert.assertTrue(repo.requireDay(id).permitsCourse(released))
        Assert.assertTrue(repo.checkCalendar(id))
        Assert.assertEquals(1,server!!.log.count { it.path == "/api/mobile/today" })
    }

    @Test fun lateReportsWithCurrentRecheckReadTodayOnceEvenWhenTheBatchIsComplete() = runBlocking {
        val calendar = PlanCalendar(true, false, emptyList(), templateHash = "same", pilot = true)
        val base = blankDay().copy(calendar = calendar)
        val yesterday = java.time.LocalDate.parse(base.date).minusDays(1).toString()
        val restricted = dayJson.encodeToString(base.copy(recheckOn = base.date))
        val spec = dayFixture(id, "a18", "sample").spec
        setup { req ->
            when (req.path) {
                "/api/mobile/day-events" -> 201 to """{"ok":true,"status":"accepted","profileVersion":3,
                    "activeCourseRecordIds":[],"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "dayState":$restricted}"""
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":3,"hasConflict":true},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":$restricted}"""
                else -> 200 to "{}"
            }
        }
        val dao = repo.db.dayDao()
        dao.store(repo.requireDay(id).cache.copy(state = dayJson.encodeToString(base)))
        for ((index, symptoms) in listOf(Symptoms(pain = true), Symptoms(chest = true)).withIndex()) {
            val event = DayEvent(yesterday, symptoms, decision = "今天不练")
            dao.add(PendingDay(event.id, id, owner, event.wire().toString(), index.toLong(), true))
        }
        Assert.assertEquals(2, repo.flushPendingSessions().syncedCount)
        Assert.assertEquals(1, server!!.log.count { it.path == "/api/mobile/today" })
        Assert.assertTrue(dao.list(owner).isEmpty())
        Assert.assertTrue(repo.requireDay(id).state.cannotStart)
        Assert.assertTrue(repo.db.profileDao().getById(id)?.hasConflict == true)
    }

    @Test fun receiptRefreshesMissingBatchAndSameVersionPollRepairsPartialDownload() = runBlocking {
        val base = blankDay()
        val old = Assignment("first",base.date,"formal","A","batch",start="07:00",end="08:00")
        val schedule = PlanCalendar(true,false,listOf(old),templateHash="sample")
        val reissued = base.copy(calendar=schedule.copy(assignments=listOf(old.copy(id="second",batchId="new-batch"))))
        val spec = dayFixture(id,"a18","fixture").spec
        val rawState = dayJson.encodeToString(reissued)
        val newRow = """{"id":"new","batchId":"new-batch","day":"A","week":2,"snapshotHash":"new-hash","envelope":${course.envelopeJson}}"""
        setup { req ->
            when (req.path) {
                "/api/mobile/day-events" -> 201 to """{"ok":true,"status":"accepted","profileVersion":3,
                    "activeCourseRecordIds":["new"],"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "dayState":$rawState}"""
                "/api/mobile/profiles/$id/version" -> 200 to """{"version":3,"templateHash":"sample"}"""
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":3,"week":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}","activeCourses":[$newRow],
                    "readiness":${dayJson.encodeToString(spec)},"dayState":$rawState}"""
                else -> 200 to "{}"
            }
        }
        val cache = repo.requireDay(id).cache
        repo.db.dayDao().store(cache.copy(spec=dayJson.encodeToString(spec.copy(week=1)),
            state=dayJson.encodeToString(base.copy(calendar=schedule))))
        repo.recordDay(repo.requireDay(id), DayEvent(base.date, schema=ACTIVITY_FORMAT, category="散步", minutes=15))
        Assert.assertEquals(1,repo.flushPendingSessions().syncedCount)
        Assert.assertNull(repo.db.courseDao().getByRecordId("row"))
        Assert.assertEquals("new-batch",repo.db.courseDao().getByRecordId("new")?.batchId)
        Assert.assertEquals(2,repo.requireDay(id).spec.week)
        fun count() = server!!.log.count { it.path == "/api/mobile/today" }
        Assert.assertEquals(1,count())

        // 模拟今天的状态已持久化，保存课程正文前进程退出。摘要版本未变也要补齐。
        repo.db.courseDao().deleteAllActiveForProfile(id)
        Assert.assertTrue(repo.checkCalendar(id))
        Assert.assertEquals("new-batch",repo.db.courseDao().getByRecordId("new")?.batchId)
        Assert.assertNull(repo.db.courseDao().getByRecordId("row"))
        Assert.assertTrue(repo.checkCalendar(id))
        Assert.assertEquals(2,count())
    }

    @Test fun explicitRefusalNeverFallsBackOffline() = runBlocking {
        setup { 409 to """{"code":"DAY_BLOCKED","message":"今天已停练"}""" }
        Assert.assertTrue(runCatching { start() }.isFailure)
        Assert.assertEquals("grant-$id",server!!.log.single { it.path == "/api/mobile/day-events" }.grant)
        server!!.close()
        Assert.assertTrue(runCatching { start() }.isFailure)
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        Assert.assertNull(repo.db.dayDao().ticket(id,owner))
    }

    @Test fun seniorRequiresFreshSupervisionAndCurrentCourseEvenOffline() = runBlocking {
        setup { error("离线") }
        server!!.close()
        val env = dayJson.decodeFromString<DeliveryEnvelopeDto>(course.envelopeJson)
        suspend fun prepare(family: Boolean?, solo: Boolean?): CachedCourseEntity {
            repo.db.dayDao().store(dayFixture(id,"a65",owner,blankDay().copy(familyRequired=family)).cache)
            val data = env.copy(course=env.course.copy(age="a65",coaching=CoachingDto(seniorGuide=solo?.let { SeniorGuideDto(it) })))
            val row = course.copy(envelopeJson=dayJson.encodeToString(data))
            repo.db.courseDao().upsertAll(listOf(row))
            return row
        }
        suspend fun attempt(row:CachedCourseEntity, mode:String?) = runCatching {
            val answers = DayAnswers(repo.requireDay(id).identity,safetyChecked=true,supervision={ mode })
            repo.startChecked(row,answers) {}
        }.isSuccess
        Assert.assertFalse(attempt(prepare(false,null),"family"))
        Assert.assertFalse(attempt(prepare(null,true),"solo"))
        Assert.assertFalse(attempt(prepare(true,true),"accompanied"))
        Assert.assertFalse(attempt(prepare(false,false),"solo"))
        val row = prepare(false,true)
        Assert.assertFalse(attempt(row,null))
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        Assert.assertTrue(attempt(row,"solo"))
        val saved = dayJson.decodeFromString<DayEvent>(repo.db.dayDao().list(owner).single().event)
        Assert.assertEquals("solo",saved.supervision)
    }

    @Test fun lowBarRequiresAllCurrentChecksEvenOffline() = runBlocking {
        setup { error("离线") }
        server!!.close()
        val prompts = listOf("承重", "高度", "场地")
        val old = repo.requireDay(id)
        val spec = old.spec.copy(variants=listOf(Variant("low-bar","低杠")),bars=listOf(BarRule("low-bar-row","low",prompts,"原文")))
        repo.db.dayDao().store(old.cache.copy(spec=dayJson.encodeToString(spec)))
        val env = dayJson.decodeFromString<DeliveryEnvelopeDto>(course.envelopeJson)
        val updated = env.copy(course=env.course.copy(source=env.course.source.copy(variant="low-bar"),
            blocks=listOf(CourseBlockDto(items=listOf(CourseItemDto(exercise="low-bar-row"))))),
            checks=env.checks+prompts.map { PreSessionCheckDto(kind="gear",condition="low",ask=it) })
        val row = course.copy(variant="low-bar",envelopeJson=dayJson.encodeToString(updated))
        repo.db.courseDao().upsertAll(listOf(row))
        val answer = DayAnswers(repo.requireDay(id).identity,safetyChecked=true)
        for (partial in listOf(emptyList(),prompts.dropLast(1))) {
            Assert.assertTrue(runCatching { repo.startChecked(row,answer.copy(equipment={partial})) {} }.isFailure)
            Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        }
        var started = false
        repo.startChecked(row,answer.copy(equipment={prompts})) { started = true }
        Assert.assertTrue(started)
        val wire = repo.db.dayDao().list(owner).single().event
        Assert.assertTrue(wire.contains("equipmentChecked"))
        Assert.assertFalse(wire.contains("承重"))
    }

    @Test fun gymSwapNeedsFreshAnswersAfterLostReplyAndUploadsOnlyTheDecision() = runBlocking {
        val prompts = listOf("占用","承重","退出","选重")
        val variant = "swap-flat"
        var seen = ""
        var online = false
        val fields = com.yangxia.app.ui.screens.FieldChecks()
        setup { req ->
            val body = dayJson.parseToJsonElement(req.body).jsonObject
            val event = dayJson.decodeFromJsonElement(DayEvent.serializer(), body.getValue("event"))
            check(event.variant == variant && event.equipmentChecked == true && prompts.none { it in req.body })
            if (!online) {
                if (seen.isNotEmpty()) error("仍然离线")
                seen = event.id
                // 发出后改答再改回。回执丢失不得使用旧答案启动。
                InstrumentationRegistry.getInstrumentation().runOnMainSync {
                    fields.answer(prompts.first(),false)
                    fields.answer(prompts.first(),true)
                }
                error("模拟回执丢失")
            }
            check(event.id == seen && body["offline"].toString() == "true")
            val state = blankDay().copy(starts=listOf(Start(seen,"flat","batch",variant,false,1,1)))
            200 to """{"ok":true,"status":"duplicate","activeCourseRecordIds":["row","flat"],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
        }
        val old = repo.requireDay(id)
        val rule = Variant(variant,"平板卧推",prompts + listOf("原文","呼吸"),"B",breathing="呼吸",order=2,
            kind="swap",from="gym-incline-press",to="gym-flat-press",prescription="原文",
            byWeek=mapOf("1" to SwapDose(2,12,90)),checks=prompts)
        val spec = old.spec.copy(venue="gym",variants=listOf(rule))
        repo.db.dayDao().store(old.cache.copy(spec=dayJson.encodeToString(spec)))
        val before = CourseItemDto(exercise=rule.from!!,sets=2,reps=12,rest=90)
        val after = before.copy(exercise=rule.to!!,name=rule.label,figure=rule.to,tempo=TempoDto("up"),
            quote=listOf("原文","呼吸"),cues=CuesDto("做法","要点","错误","发力","呼吸"))
        fun lesson(key: String, alt: Boolean): CachedCourseEntity {
            val source = CourseSourceDto(product="健身房样例",day="B",segment=1,type="标准",phase="起始",variant=variant.takeIf { alt })
            val items = listOf(CourseItemDto(exercise="gym-chest-press"),if (alt) after else before)
            val env = DeliveryEnvelopeDto(course=CourseDto(id=key,source=source,blocks=listOf(CourseBlockDto(items=items))),
                checks=listOf(PreSessionCheckDto(kind="readiness")) + if (!alt) emptyList() else
                    prompts.map { PreSessionCheckDto(kind="gear",condition="swap",ask=it) })
            return course.copy(courseRecordId=key,courseId=key,day="B",variant=source.variant.orEmpty(),envelopeJson=dayJson.encodeToString(env))
        }
        val row = lesson("flat",true)
        repo.db.courseDao().upsertAll(listOf(lesson("row",false),row))
        val identity = repo.requireDay(id).identity
        prompts.forEach { fields.answer(it,true) }
        fun capture() = DayAnswers(identity,safetyChecked=true,equipment=fields.confirmed(prompts))
        var played = ""
        Assert.assertTrue(runCatching { repo.startChecked(row,capture()) { played = it } }.isFailure)
        Assert.assertEquals("",played)
        Assert.assertTrue(seen.isNotBlank() && repo.db.dayDao().list(owner).single().offline)
        repo.startChecked(row,capture()) { played = it }
        Assert.assertEquals(seen,played)
        Assert.assertTrue(repo.stillPlayable(id,"flat","hash",played,prompts))
        online = true
        Assert.assertEquals(1,repo.flushPendingSessions().syncedCount)
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        val current = repo.requireDay(id)
        val changed = spec.copy(variants=listOf(rule.copy(checks=prompts.reversed())))
        repo.db.dayDao().store(current.cache.copy(spec=dayJson.encodeToString(changed)))
        Assert.assertFalse(repo.stillPlayable(id,"flat","hash",played,prompts))
    }

    @Test fun changingConditionDuringReceiptRequiresFreshAnswersForSameStart() = runBlocking {
        val checks = ConditionChecks()
        var accepted = ""
        setup { req ->
            val body = dayJson.parseToJsonElement(req.body).jsonObject
            val event = dayJson.decodeFromJsonElement(DayEvent.serializer(), body.getValue("event"))
            accepted = event.id
            // 服务端已接受，回执尚未到达。此时发现支撑不合适，随后改回也不能自动开播。
            InstrumentationRegistry.getInstrumentation().runOnMainSync {
                checks.answer(0, false)
                checks.answer(0, true)
            }
            val state = blankDay().copy(starts = listOf(Start(accepted, "row", "batch", "", false, 1, 1)))
            201 to """{"ok":true,"status":"accepted","activeCourseRecordIds":["row"],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
        }
        val env = dayJson.decodeFromString<DeliveryEnvelopeDto>(course.envelopeJson)
        val support = PreSessionCheckDto(kind = "condition", condition = "本次划船支撑", requiresYes = true)
        val row = course.copy(envelopeJson = dayJson.encodeToString(env.copy(checks = env.checks + support)))
        repo.db.courseDao().upsertAll(listOf(row))
        val identity = repo.requireDay(id).identity
        fun capture() = DayAnswers(identity, safetyChecked = true, conditions = checks.capture())
        var played = ""
        checks.answer(0, true)
        val beforeLeaving = capture()
        checks.clear()
        checks.answer(0, true)
        Assert.assertTrue(runCatching { repo.startChecked(row, beforeLeaving) { played = it } }.isFailure)
        Assert.assertNull(repo.db.dayDao().ticket(id,owner))
        Assert.assertEquals("", accepted)

        val pending = capture()
        Assert.assertTrue(runCatching { repo.startChecked(row, pending) { played = it } }.isFailure)
        Assert.assertEquals("", played)
        Assert.assertTrue(accepted.isNotBlank())
        Assert.assertNotNull(repo.db.dayDao().ticket(id,owner))
        server!!.close()
        checks.answer(0, false)
        Assert.assertTrue(runCatching { repo.startChecked(row, capture()) { played = it } }.isFailure)
        Assert.assertEquals("", played)
        checks.answer(0, true)
        repo.startChecked(row, capture()) { played = it }
        Assert.assertEquals(accepted, played)
        Assert.assertNull(repo.db.dayDao().ticket(id,owner))
    }

    @Test fun leavingBeforePlaybackKeepsAcceptedStartForCheckedRetryOnly() = runBlocking {
        var accepted = ""
        setup { req ->
            val body = dayJson.parseToJsonElement(req.body).jsonObject
            val event = dayJson.decodeFromJsonElement(DayEvent.serializer(),body.getValue("event"))
            accepted = event.id
            val state = blankDay().copy(starts=listOf(Start(accepted,"row","batch","",false,1,1)))
            201 to """{"ok":true,"status":"accepted","activeCourseRecordIds":["row"],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
        }
        val answers = DayAnswers(repo.requireDay(id).identity,safetyChecked=true)
        var called = false
        var selected = true
        Assert.assertTrue(runCatching {
            // 第一次检查仍在原页面，删除预约挂起时换档。
            repo.startChecked(course, answers, stillSelected = { selected.also { selected = false } }) { called = true }
        }.isFailure)
        Assert.assertFalse(called)
        Assert.assertTrue(accepted.isNotBlank())
        Assert.assertNotNull(repo.db.dayDao().ticket(id,owner))
        server!!.close()
        // 返回原档案后，仍要重新核对。未通过不消耗预约，已开播不再重试。
        Assert.assertTrue(runCatching {
            repo.startChecked(course, answers.copy(safetyChecked=false)) { called = true }
        }.isFailure)
        Assert.assertFalse(called)
        Assert.assertEquals(accepted,start())
        Assert.assertNull(repo.db.dayDao().ticket(id,owner))
        Assert.assertTrue(runCatching { start() }.isFailure)
    }

    @Test fun playbackFailureAfterHandoffCannotRestoreStart() = runBlocking {
        setup { error("离线") }
        server!!.close()
        val answers = DayAnswers(repo.requireDay(id).identity,safetyChecked=true)
        val error = runCatching {
            repo.startChecked(course, answers) { error("已交给播放器，无法判定是否开播") }
        }.exceptionOrNull()
        Assert.assertEquals("已交给播放器，无法判定是否开播",error?.message)
        Assert.assertNull(repo.db.dayDao().ticket(id,owner))
        Assert.assertTrue(runCatching { start() }.isFailure)
    }

    @Test fun offlineStartSurvivesRestartAndReissueCannotResetIt() = runBlocking {
        setup { error("不应访问服务") }
        server!!.close()
        val first = start()
        Assert.assertTrue(repo.stillPlayable(id,"row","hash",first))
        Assert.assertTrue(repo.db.dayDao().list(owner).single().offline)
        repo.quickJsProvider.close()
        repo = YangXiaRepository(app)
        Assert.assertTrue(runCatching { start() }.isFailure)
        val reissued = course.copy(courseRecordId="other",batchId="new")
        repo.db.courseDao().upsertAll(listOf(reissued))
        val v = repo.requireDay(id)
        Assert.assertTrue(runCatching { repo.startChecked(reissued,DayAnswers(v.identity,safetyChecked=true)) {} }.isFailure)
        repo.recordDay(v,DayEvent(v.date, Symptoms(dizzy=true),decision="今天不练",pending=true,recovery="adult"))
        Assert.assertFalse(repo.stillPlayable(id,"row","hash",first))
        val stopped = repo.requireDay(id).state
        Assert.assertTrue(stopped.symptoms.dizzy && stopped.blocked && stopped.pendingIds.size==1 && stopped.recoveries.size==1)
    }

    @Test fun duplicateReplyKeepsNewRestrictionAndNoRawAnswers() = runBlocking {
        setup { req ->
            val body = dayJson.parseToJsonElement(req.body).jsonObject
            check(body.keys == setOf("profileId","event"))
            val event = dayJson.decodeFromJsonElement(DayEvent.serializer(),body.getValue("event"))
            check(event.wire().keys == setOf("schema","id","date","symptoms","decision","courseRecordId","batchId","variant","half","part","parts"))
            val state = blankDay().copy(blocked=true,decision="今天不练",starts=listOf(Start(event.id,"row","batch","",false,1,1)))
            200 to """{"ok":true,"status":"duplicate","activeCourseRecordIds":["row"],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
        }
        Assert.assertTrue(runCatching { start() }.isFailure)
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        Assert.assertTrue(repo.requireDay(id).state.blocked)
    }

    private fun teenRules(): kotlinx.serialization.json.JsonObject {
        val raw = InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json").bufferedReader().use {
            dayJson.parseToJsonElement(it.readText()).jsonObject.getValue("readiness").jsonObject
                .getValue("byProduct").jsonObject.getValue("13-17岁-纯徒手版")
        }
        return kotlinx.serialization.json.JsonObject(raw.jsonObject + ("version" to kotlinx.serialization.json.JsonPrimitive(1)))
    }

    @Test fun precomputedRefusalBlocksSameVersionTeenCacheUntilFullRefresh() = runBlocking {
        val full = teenRules()
        val state = dayJson.encodeToString(blankDay())
        fun row(key: String) = """{"id":"$key","day":"A","batchId":"batch-$key","snapshotHash":"hash-$key",
            "envelope":{"profileId":"$id","snapshotHash":"hash-$key","checks":[{"kind":"readiness"}],
            "course":{"id":"$key","name":"合成样例","age":"a13","source":{"day":"A"}}}}"""
        val rejection = AtomicReference<String?>(null)
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        setup { req ->
            val code = rejection.get()
            when (req.path) {
                "/api/mobile/today" -> {
                    val ids = if (code == null) listOf("row") else listOf("row", "first", "denied", "unused")
                    200 to """{"profile":{"id":"$id","age":"a13","timezone":"Asia/Shanghai","version":2},
                        "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                        "readiness":$full,"dayState":$state,"activeCourses":[${ids.joinToString { row(it) }}]}"""
                }
                "/api/mobile/courses/denied" -> {
                    check(req.query == "withTimeline=1")
                    if (code == "late") {
                        entered.countDown()
                        check(release.await(10, TimeUnit.SECONDS))
                    }
                    if (code == "UPGRADE_REQUIRED") 426 to """{"code":"UPGRADE_REQUIRED","message":"请升级"}"""
                    else if (code == "COURSE_NOT_STARTED") 409 to """{"code":"COURSE_NOT_STARTED","message":"训练周明天开始"}"""
                    else 409 to """{"code":"READINESS_UNAVAILABLE","message":"规则缺失"}"""
                }
                else -> 200 to "{}"
            }
        }
        val old = repo.prefsStore.prefsFlow.first().useServerPrecomputed
        try {
            repo.prefsStore.update { it.copy(useServerPrecomputed = true) }
            repo.refreshTodayForProfile(id)
            val normal = repo.requireDay(id)
            val original = checkNotNull(repo.db.courseDao().getByRecordId("row"))
            val answers = DayAnswers(normal.identity, safetyChecked = true, teenSafetyChecked = true, warmup = { true })
            Assert.assertFalse(normal.state.cannotStart)
            // 后发的完整刷新已经落地时，旧请求迟到的拒绝不能撤销新结果。
            rejection.set("late")
            val stale = async(Dispatchers.IO) { repo.refreshTodayForProfile(id) }
            Assert.assertTrue(entered.await(10, TimeUnit.SECONDS))
            rejection.set(null)
            repo.refreshTodayForProfile(id)
            release.countDown()
            stale.await()
            Assert.assertFalse(repo.requireDay(id).state.cannotStart)
            for ((code, reason) in listOf("READINESS_UNAVAILABLE" to REFRESH_TEEN,
                "COURSE_NOT_STARTED" to REFRESH_DAY, "UPGRADE_REQUIRED" to REFRESH_DAY)) {
                rejection.set(code)
                val error = runCatching { repo.refreshTodayForProfile(id) }.exceptionOrNull()
                Assert.assertEquals(code, (error as? ApiHttpException)?.code)
                Assert.assertEquals(reason, repo.db.dayDao().cache(id)?.blocked)
                Assert.assertNull(repo.db.courseDao().getByRecordId("first"))
                Assert.assertNull(repo.db.courseDao().getByRecordId("denied"))
                Assert.assertTrue(server!!.log.none { it.path == "/api/mobile/courses/unused" })
                if (code == "UPGRADE_REQUIRED") server!!.close()
                Assert.assertEquals(reason, runCatching { repo.requireDay(id) }.exceptionOrNull()?.message)
                Assert.assertEquals(reason, runCatching { repo.startChecked(original, answers) {} }.exceptionOrNull()?.message)
                Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
                if (code != "UPGRADE_REQUIRED") {
                    rejection.set(null)
                    repo.refreshTodayForProfile(id)
                    Assert.assertFalse(repo.requireDay(id).state.cannotStart)
                }
            }
        } finally {
            release.countDown()
            repo.prefsStore.update { it.copy(useServerPrecomputed = old) }
        }
    }

    @Test fun oldTeenCacheStopsPlaybackAndRetainsUnsentSafetyUntilFullRefresh() = runBlocking {
        val full = teenRules()
        val spec = dayJson.decodeFromJsonElement(Readiness.serializer(), full)
        val old = spec.copy(questions = spec.questions.filterNot { it.id == "head-medical" })
        val state = blankDay().copy(starts = listOf(Start("opened", "row", "batch", "", false, 1, 1)))
        var supplied = dayJson.encodeToString(old)
        setup { req ->
            if (req.path == "/api/mobile/today")
                200 to """{"profile":{"id":"$id","age":"a13","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":$supplied,"dayState":${dayJson.encodeToString(state)}}"""
            else 200 to "{}"
        }
        val cache = dayFixture(id, "a13", owner, state).cache.copy(spec = dayJson.encodeToString(old))
        val dao = repo.db.dayDao()
        dao.store(cache)
        Assert.assertEquals(REFRESH_TEEN, runCatching { repo.stillPlayable(id, "row", "hash", "opened") }.exceptionOrNull()?.message)
        val stop = DayEvent(state.date, Symptoms(dizzy = true), decision = "今天不练", pending = true)
        val pending = PendingDay(stop.id, id, owner, stop.wire().toString(), 0, true)
        dao.add(pending)
        repo.refreshTodayForProfile(id)
        val held = withTimeout(5_000) { repo.dayScreen(id).first() }
        Assert.assertNull(held.view)
        Assert.assertEquals(REFRESH_TEEN, held.problem)
        Assert.assertEquals(1, held.pendingDayCount)
        supplied = full.toString()
        repo.refreshTodayForProfile(id)
        val fresh = repo.requireDay(id)
        Assert.assertTrue(fresh.state.cannotStart && fresh.state.symptoms.dizzy)
        Assert.assertEquals(listOf(stop.id), fresh.state.pendingIds)
        Assert.assertEquals(listOf(pending), dao.list(owner))
        Assert.assertTrue(runCatching { repo.recordDay(fresh.copy(cache = cache), DayEvent(fresh.date, decision = "照常")) }.isFailure)
    }

    @Test fun missingTeenRulesAcknowledgeFactsButOldAnswersNeverClearPendingReview() = runBlocking {
        val day = blankDay()
        val stop = DayEvent(day.date, Symptoms(dizzy = true), decision = "今天不练", pending = true)
        val oldAnswer = DayEvent(day.date, decision = "照常", priorId = stop.id, priorDate = day.date, checkedIds = listOf(stop.id))
        val locked = day.copy(blocked = true, decision = "今天不练", symptoms = stop.symptoms, pendingIds = listOf(stop.id),
            pendingDates = mapOf(stop.id to day.date), recheckOn = day.date, calendar = PlanCalendar(false, false, emptyList()))
        val received = java.util.concurrent.CopyOnWriteArrayList<DayEvent>()
        setup { req ->
            if (req.path == "/api/mobile/day-events") {
                received += dayJson.decodeFromJsonElement(DayEvent.serializer(), dayJson.parseToJsonElement(req.body).jsonObject.getValue("event"))
                200 to """{"ok":true,"status":"accepted","activeCourseRecordIds":[],"canCollectDayEvents":true,"readiness":null,
                    "profileVersion":${received.size + 1},"recheckRequired":true,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(locked)}}"""
            } else 409 to """{"code":"READINESS_UNAVAILABLE","message":"规则缺失"}"""
        }
        val dao = repo.db.dayDao()
        dao.store(dayFixture(id, "a13", owner, day).cache)
        listOf(stop, oldAnswer).forEachIndexed { index, event ->
            dao.add(PendingDay(event.id, id, owner, event.wire().toString(), index.toLong(), true))
        }
        Assert.assertEquals(2, repo.flushPendingSessions().syncedCount)
        Assert.assertEquals(listOf(stop, oldAnswer), received.toList())
        Assert.assertTrue(dao.list(owner).isEmpty())
        val after = checkNotNull(dao.cache(id))
        Assert.assertEquals(REFRESH_TEEN, after.blocked)
        val saved = dayJson.decodeFromString<DayState>(after.state)
        Assert.assertTrue(saved.cannotStart && saved.symptoms.dizzy)
        Assert.assertEquals(listOf(stop.id), saved.pendingIds)
        Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
    }

    private fun restrictedState(day: DayState) = day.copy(recheckOn = day.date,
        calendar = PlanCalendar(false, false, emptyList(), templateHash = "updated"))

    /** 只在隔离包的临时触发器中模拟写入失败；不改变应用数据库结构。 */
    private suspend fun interruptedWrite(operation: String, verify: suspend () -> Unit) {
        val db = repo.db.openHelper.writableDatabase
        db.execSQL("CREATE TEMP TRIGGER stop_receipt BEFORE $operation BEGIN SELECT RAISE(ABORT,'rollback'); END")
        try { verify() } finally { db.execSQL("DROP TRIGGER stop_receipt") }
    }

    private fun receipt(day: DayState, key: String, session: Boolean = false, version: Int = 5): String {
        val proof = if (session) """"receiptKind":"session","receiptStartEventId":"opening","id":"session-row""""
            else """"receiptKind":"day""""
        return """{"ok":true,"status":"duplicate","receiptOnly":true,"receiptProfileId":"$id","receiptRequestId":"$key",$proof,
            "profileVersion":$version,"activeCourseRecordIds":[],"timezone":"Asia/Shanghai","canCollectDayEvents":true,
            "serverNow":"${Instant.now()}","readiness":null,"dayState":${dayJson.encodeToString(day)}}"""
    }

    @Test fun restrictedDayReceiptPersistsEvenWithNoCacheAndNoFollowupConnection() = runBlocking {
        val day = blankDay()
        val oldDate = java.time.LocalDate.parse(day.date).minusDays(1).toString()
        val report = DayEvent(oldDate, Symptoms(chest = true), id = "late", pending = true, decision = "今天不练")
        val received = restrictedState(day).copy(pendingIds = listOf(report.id), medicalIds = listOf(report.id),
            pendingDates = mapOf(report.id to oldDate), blocked = true)
        setup { req ->
            if (req.path == "/api/mobile/day-events") 200 to receipt(received, report.id)
            else error("重取今天时断网")
        }
        val dao = repo.db.dayDao()
        dao.clearCache()
        dao.add(PendingDay(report.id, id, owner, report.wire().toString(), 1L, true))
        val result = repo.flushPendingSessions()
        Assert.assertEquals(1, result.syncedCount)
        Assert.assertTrue(result.receipts.single().restricted)
        Assert.assertEquals(oldDate, result.receipts.single().date)
        Assert.assertTrue(dao.list(owner).isEmpty())
        Assert.assertEquals(RECEIPT_LOCK, dao.cache(id)?.blocked)
        Assert.assertEquals(listOf(report.id), dayJson.decodeFromString<DayState>(checkNotNull(dao.cache(id)).state).medicalIds)
        Assert.assertNull(repo.db.courseDao().getByRecordId("row"))
        Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        repo.flushPendingSessions()
        Assert.assertEquals(result.receipts, repo.receipts.value)
        Assert.assertEquals(1, server!!.log.count { it.path == "/api/mobile/day-events" })
    }

    @Test fun restrictedPracticeRequiresVerifiedOriginalAndCannotReuseOldLessons() = runBlocking {
        val day = blankDay()
        val state = restrictedState(day).copy(fallIds = listOf("fall"), blocked = true)
        val reply = AtomicReference("""{"ok":true,"status":"duplicate","activeCourseRecordIds":[]}""")
        setup { req ->
            if (req.path == "/api/mobile/sessions") 200 to reply.get()
            else error("无新版今天")
        }
        val original = PendingSessionEntity("key", id, "row", "c", "hash", Instant.now().toString(),
            """{"symptoms":{"pain":false,"dizzy":false,"chest":false}}""",
            null, null, 0, 0L, owner, "opening", false)
        repo.db.dayDao().store(dayFixture(id, "a65", owner).cache)
        repo.db.pendingSessionDao().insertIgnore(original)
        for (response in listOf(reply.get(), receipt(state, "other", true), receipt(state, "key", true).replace("opening", "wrong"))) {
            reply.set(response)
            val failed = repo.flushPendingSessions()
            Assert.assertEquals(0, failed.syncedCount)
            Assert.assertTrue(failed.receipts.isEmpty())
            Assert.assertEquals("key", repo.db.pendingSessionDao().listAll().single().idempotencyKey)
            Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        }
        reply.set(receipt(state, "key", true))
        interruptedWrite("DELETE ON pending_sessions") {
            Assert.assertEquals(0, repo.flushPendingSessions().syncedCount)
            Assert.assertEquals("key", repo.db.pendingSessionDao().listAll().single().idempotencyKey)
            Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        }
        val success = repo.flushPendingSessions()
        Assert.assertEquals(1, success.syncedCount)
        Assert.assertTrue(success.receipts.single().practice && success.receipts.single().restricted)
        Assert.assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
        Assert.assertTrue(repo.db.courseDao().listByProfile(id).none { it.status == "active" })
        val saved = checkNotNull(repo.db.dayDao().cache(id))
        Assert.assertEquals(listOf("fall"), dayJson.decodeFromString<DayState>(saved.state).fallIds)
        Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
    }

    @Test fun malformedRestrictedSnapshotsAndInterruptedCommitKeepQueueAndGuards() = runBlocking {
        val day = blankDay()
        val report = DayEvent(day.date, Symptoms(pain = true), id = "local", decision = "今天不练")
        val locked = restrictedState(day).copy(blocked = true, symptoms = report.symptoms)
        val valid = receipt(locked, report.id)
        val reply = AtomicReference(valid)
        setup { req ->
            if (req.path == "/api/mobile/day-events") 200 to reply.get()
            else error("暂不能完整刷新")
        }
        val dao = repo.db.dayDao()
        val original = dayFixture(id, "a65", owner, day.copy(medicalIds = listOf("prior"))).cache.copy(version = 3)
        dao.store(original)
        dao.add(PendingDay(report.id, id, owner, report.wire().toString(), 2L, true))
        suspend fun expectPending() {
            Assert.assertEquals(0, repo.flushPendingSessions().syncedCount)
            Assert.assertEquals(report.id, dao.list(owner).single().id)
            Assert.assertEquals(original.state, dao.cache(id)?.state)
            Assert.assertNotNull(dao.cache(id)?.blocked)
        }
        for (response in listOf(valid.replace("Asia/Shanghai", "UTC"), valid.replace("fallIds", "removed"),
            receipt(locked, report.id, version = 2), receipt(locked.copy(recheckOn = "2099-01-01"), report.id))) {
            reply.set(response)
            expectPending()
        }
        reply.set(valid)
        dao.store(original.copy(spec = "{"))
        expectPending()
        Assert.assertEquals("{", dao.cache(id)?.spec)
        dao.store(original)
        repo.db.courseDao().upsertAll(listOf(course))
        for (operation in listOf("DELETE ON cached_courses", "INSERT ON day_cache", "DELETE ON pending_day")) {
            interruptedWrite(operation) { expectPending() }
            Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        }
        Assert.assertEquals(1,repo.flushPendingSessions().syncedCount)
        Assert.assertTrue(dao.list(owner).isEmpty())
        val cache = checkNotNull(dao.cache(id))
        Assert.assertTrue(dayJson.decodeFromString<List<DayState>>(cache.restoreGuard).any { "prior" in it.medicalIds })
        Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
    }

    @Test fun anotherProfilesHealthRejectionDoesNotAppearOnThisProfilesRefresh() = runBlocking {
        val other = "00000000-0000-4000-8000-0000000000b7"
        val base = blankDay()
        val spec = dayFixture(id, "a18", "sample").spec
        setup(other) { req ->
            when (req.path) {
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","timezone":"Asia/Shanghai","version":2},
                    "supported":true,"canCollectDayEvents":true,"serverNow":"${Instant.now()}",
                    "readiness":${dayJson.encodeToString(spec)},"dayState":${dayJson.encodeToString(base)}}"""
                "/api/mobile/sessions" -> if (req.grant == "grant-$other") 409 to
                    """{"code":"CONSENT_REQUIRED","message":"监护人要重新确认健康信息","details":{"gaps":[{"kind":"健康信息","scope":"训练"}]}}"""
                    else 201 to """{"ok":true,"status":"created"}"""
                else -> 200 to "{}"
            }
        }
        val key = checkNotNull(repo.tokenStore.loadCredentials()).owner(other)
        repo.prefsStore.setActiveProfileId(id)
        val inst = InstrumentationRegistry.getInstrumentation()
        lateinit var vm: AppViewModel
        inst.runOnMainSync { vm = AppViewModel(app.applicationContext as Application, repo) }
        try {
            withTimeout(10_000) { while (vm.busy.value || vm.dayScreen.value.view == null) delay(20) }
            val first = PendingSessionEntity("a", id, "row", "c", "hash", Instant.now().toString(),
                "{}", null, null, 0, 1L, owner)
            repo.db.pendingSessionDao().insertIgnore(first)
            repo.db.pendingSessionDao().insertIgnore(first.copy(idempotencyKey = "b", profileId = other, owner = key, createdAt = 2L))
            inst.runOnMainSync { vm.refreshAll() }
            withTimeout(10_000) { while (vm.busy.value || !repo.prefsStore.collectionHeld(other, key)) delay(20) }
            Assert.assertEquals(id, vm.devicePrefs.value.activeProfileId)
            Assert.assertNull(vm.error.value)
            val pending = repo.db.pendingSessionDao().listAll().single()
            Assert.assertEquals(other, pending.profileId)
            Assert.assertEquals("CONSENT_REQUIRED", pending.lastErrorCode)
            Assert.assertTrue(pending.lastErrorMessage.orEmpty().contains("监护人"))
            Assert.assertFalse(repo.prefsStore.collectionHeld(id, owner))
            Assert.assertEquals(1, server!!.log.count { it.path == "/api/mobile/sessions" && it.grant == "grant-$other" })
        } finally {
            inst.runOnMainSync { vm.viewModelScope.cancel() }
            repo.prefsStore.holdCollection(other, key, false)
        }
    }

    @Test fun pendingWithdrawalNeverPostsOrAutoRechecksThatOwnerDuringFamilySync() = runBlocking {
        val other = "00000000-0000-4000-8000-0000000000b9"
        setup(other) { req ->
            if (req.path == "/api/mobile/sessions" && req.grant == "grant-$id")
                201 to """{"ok":true,"status":"created"}"""
            else error("不应替另一份档案核对或补传")
        }
        val key = checkNotNull(repo.tokenStore.loadCredentials()).owner(other)
        repo.prefsStore.setActiveProfileId(id)
        repo.prefsStore.setWithdrawalPending(other, key, true)
        try {
            val a = PendingSessionEntity("a", id, "row", "c", "hash", Instant.now().toString(),
                "{}", null, null, 0, 2L, owner)
            val b = a.copy(idempotencyKey = "b", profileId = other, owner = key, createdAt = 1L, startEventId = "start-b")
            repo.db.pendingSessionDao().insertIgnore(a)
            repo.db.pendingSessionDao().insertIgnore(b)
            val accepted = repo.flushPendingSessions()
            Assert.assertEquals(id, accepted.receipts.single().profileId)
            Assert.assertNull(accepted.lastError)
            repo.prefsStore.setActiveProfileId(other)
            val blocked = repo.flushPendingSessions()
            Assert.assertTrue(blocked.lastError.orEmpty().contains("撤回结果还没核实"))
            Assert.assertTrue(repo.prefsStore.withdrawalPending(other, key))
            Assert.assertEquals(b, repo.db.pendingSessionDao().listAll().single())
            Assert.assertEquals("grant-$id", server!!.log.single { it.method == "POST" }.grant)
            Assert.assertFalse(server!!.log.any { it.path == "/api/mobile/today" || it.path == "/api/mobile/consents" })
        } finally {
            repo.prefsStore.setWithdrawalPending(other, key, false)
        }
    }

    @Test fun clockAndWithdrawalErrorsStayWithTheirOwnProfileEvenAfterAnotherError() = runBlocking {
        val other = "00000000-0000-4000-8000-0000000000b8"
        val phase = AtomicReference("clock")
        setup(other) { req ->
            when {
                req.path == "/api/mobile/consents" -> 503 to """{"code":"BUSY","message":"请稍后再试"}"""
                req.grant == "grant-$id" -> 503 to """{"code":"BUSY","message":"本档暂时未收，请重试"}"""
                phase.get() == "clock" -> 409 to """{"code":"CLOCK_SKEW_FUTURE","message":"其他档案时钟超前"}"""
                else -> 409 to """{"code":"CONSENT_WITHDRAWN","message":"其他档案已撤回"}"""
            }
        }
        val key = checkNotNull(repo.tokenStore.loadCredentials()).owner(other)
        val first = PendingSessionEntity("a", id, "row", "c", "hash", Instant.now().toString(),
            "{}", null, null, 0, 1L, owner)
        repo.db.pendingSessionDao().insertIgnore(first)
        repo.db.pendingSessionDao().insertIgnore(first.copy(idempotencyKey = "b", profileId = other, owner = key, createdAt = 2L))
        repo.prefsStore.setActiveProfileId(id)
        fun ownFailure(report: com.yangxia.app.data.SyncReport) {
            Assert.assertFalse(report.clockSkewBlocked)
            Assert.assertEquals("本档暂时未收，请重试", report.lastError)
        }
        ownFailure(repo.flushPendingSessions())
        repo.prefsStore.setActiveProfileId(other)
        val clock = repo.flushPendingSessions()
        Assert.assertTrue(clock.clockSkewBlocked)
        Assert.assertEquals("其他档案时钟超前", clock.lastError)
        phase.set("withdrawn")
        repo.prefsStore.setActiveProfileId(id)
        ownFailure(repo.flushPendingSessions())
        Assert.assertTrue(other in repo.prefsStore.withdrawnFlow.first())
        ownFailure(repo.flushPendingSessions())
        Assert.assertEquals(2, repo.db.pendingSessionDao().listAll().size)
    }

    @Test fun healthHoldKeepsThisOwnersDayAndPracticeAcrossRestartButAllowsOtherProfile() = runBlocking {
        val other = "00000000-0000-4000-8000-00000000000e"
        val state = restrictedState(blankDay())
        val phase = AtomicReference("missing")
        fun status() = """{"profileId":"$id","age":"a18","items":[
            {"kind":"健康信息","by":"本人","scope":"训练","status":"过期","needsHealthUpdate":${phase.get() != "channel"}},
            {"kind":"风险告知","by":"本人","scope":"训练","status":"过期"}]}"""
        setup(other) { req ->
            when (req.path) {
                "/api/mobile/today" -> 200 to """{"profile":{"id":"$id","age":"a18","version":2},"consentRequired":${status()}}"""
                "/api/mobile/consents" -> if (phase.get() == "offline") error("断网")
                    else 200 to """{"blocked":true,"status":${status()}}"""
                "/api/mobile/day-events" -> 200 to receipt(state, "held-day")
                "/api/mobile/sessions" -> if (req.grant == "grant-$other") 201 to """{"ok":true,"status":"created"}"""
                    else 200 to receipt(state, "held-practice", session = true)
                else -> error("意外的请求")
            }
        }
        val account = checkNotNull(repo.tokenStore.loadCredentials())
        repo.prefsStore.setActiveProfileId(id)
        val event = DayEvent(state.date, Symptoms(pain = true), id = "held-day", decision = "今天不练")
        val day = PendingDay(event.id, id, owner, event.wire().toString(), 1L, true)
        val practice = PendingSessionEntity("held-practice", id, "row", "c", "snapshot", Instant.now().toString(),
            "{}", null, null, 0, 2L, owner, "opening", false)
        repo.db.dayDao().add(day)
        repo.db.pendingSessionDao().insertIgnore(practice)
        repo.db.pendingSessionDao().insertIgnore(practice.copy(idempotencyKey = "other", profileId = other,
            startEventId = null, owner = account.owner(other), createdAt = 3L))
        repo.refreshTodayForProfile(id)
        Assert.assertTrue(repo.prefsStore.collectionHeld(id, owner))
        Assert.assertFalse(repo.prefsStore.collectionHeld(id, account.owner(other)))
        Assert.assertFalse(repo.prefsStore.collectionHeld(id, "$owner-renewed"))
        val first = repo.flushPendingSessions()
        Assert.assertEquals(1, first.syncedCount)
        Assert.assertTrue(first.lastError.orEmpty().contains("健康信息"))
        Assert.assertEquals(other, first.receipts.single().profileId)
        repo.quickJsProvider.close()
        repo = YangXiaRepository(app)
        phase.set("offline")
        Assert.assertEquals(0, repo.flushPendingSessions().syncedCount)
        val restart = repo.prefsStore.collectionLimits.first()
        Assert.assertEquals(LocalCollection.HEALTH, restart.forOwner(id, owner))
        Assert.assertEquals(LocalCollection.OPEN, restart.forOwner(other, account.owner(other)))
        Assert.assertEquals(LocalCollection.OPEN, restart.forOwner(id, "$owner-renewed"))
        Assert.assertEquals(day, repo.db.dayDao().list(owner).single())
        Assert.assertEquals(practice, repo.db.pendingSessionDao().listAll().single())
        val log = checkNotNull(server).log
        Assert.assertEquals(1, log.count { it.method == "POST" })
        Assert.assertEquals("grant-$other", log.single { it.method == "POST" }.grant)
        phase.set("channel")
        Assert.assertEquals(2, repo.flushPendingSessions().syncedCount)
        Assert.assertFalse(repo.prefsStore.collectionHeld(id, owner))
        Assert.assertEquals(LocalCollection.OPEN, repo.prefsStore.collectionLimits.first().forOwner(id, owner))
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        Assert.assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
        Assert.assertEquals(2, log.count { it.method == "POST" && it.grant == "grant-$id" })
        Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
    }

    @Test fun missingH3RemovesOfflinePermissionEvenAfterRestart() = runBlocking {
        setup { 200 to """{"profile":{"id":"$id","age":"a18","version":2},"supported":true,"canCollectDayEvents":false,"consentRequired":{"profileId":"$id","items":[{"kind":"健康信息","by":"本人","status":"过期","needsHealthUpdate":true}]}}""" }
        val old = repo.requireDay(id)
        repo.refreshTodayForProfile(id)
        server!!.close()
        repo.quickJsProvider.close()
        repo = YangXiaRepository(app)
        Assert.assertTrue(runCatching { repo.recordDay(old,DayEvent(old.date,decision="照常")) }.isFailure)
        Assert.assertTrue(runCatching { start() }.isFailure)
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
    }

    @Test fun interruptedSupplementKeepsOriginalGrantAndIdAcrossRetry() = runBlocking {
        val received = java.util.concurrent.CopyOnWriteArrayList<DayEvent>()
        val lost = java.util.concurrent.atomic.AtomicBoolean(true)
        setup { req ->
            check(req.path == "/api/mobile/day-events" && req.grant == "grant-$id")
            val event = dayJson.decodeFromJsonElement(DayEvent.serializer(), dayJson.parseToJsonElement(req.body).jsonObject.getValue("event"))
            received += event
            if (lost.get()) error("模拟服务端已收到但回执中断")
            val state = blankDay().copy(blocked = true, decision = "今天不练", symptoms = event.symptoms)
            200 to """{"ok":true,"status":"duplicate","activeCourseRecordIds":["row"],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
        }
        val credentials = checkNotNull(repo.tokenStore.loadCredentials())
        val report = repo.symptomInbox.prepare(com.yangxia.app.service.WorkoutSessionState(
            status = com.yangxia.app.service.WorkoutPhaseStatus.COMPLETED, originalOwner = owner,
            profileId = id, originalTimezone = "", courseRecordId = "row", startEventId = "finished"), "胸闷")
        repo.symptomInbox.capture(report)
        repo.quickJsProvider.close()
        repo = YangXiaRepository(app)
        val srv = checkNotNull(server)
        val other = AuthCredentials(srv.url, "other", "mobile_account", null, null, "other").verified(id, principal = "other")
        srv.identity.bound = null
        srv.identity.principal = "other"
        repo.tokenStore.saveCredentials(other)
        repo.db.dayDao().store(dayFixture(id, "a18", other.owner(id)).cache)
        repo.restoreCredentials()
        val reason = runCatching { repo.requireDay(id) }.exceptionOrNull()?.message.orEmpty()
        Assert.assertTrue(reason, reason.contains("原身份") && !reason.contains("胸"))
        Assert.assertEquals(0, repo.flushPendingSessions().syncedCount)
        Assert.assertTrue(srv.log.none { it.path == "/api/mobile/day-events" })
        srv.identity.bound = id
        repo.tokenStore.saveCredentials(credentials)
        repo.db.dayDao().store(dayFixture(id, "a18", owner).cache)
        repo.restoreCredentials()
        Assert.assertEquals(0, repo.flushPendingSessions().syncedCount)
        Assert.assertEquals(report.id, repo.db.dayDao().list(owner).single().id)
        Assert.assertTrue(received.isNotEmpty())
        lost.set(false)
        Assert.assertEquals(1, repo.flushPendingSessions().syncedCount)
        Assert.assertTrue(received.size >= 2 && received.distinct().size == 1)
        Assert.assertEquals(report.id, received.first().id)
        Assert.assertEquals(Symptoms(chest = true), received.first().symptoms)
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty() && repo.requireDay(id).state.blocked)
    }

    @Test fun sameProfileIdOnAnotherServerNeverReceivesQueue() = runBlocking {
        setup { error("不应传到另一台服务器") }
        val v = repo.requireDay(id)
        repo.recordDay(v,DayEvent(v.date,decision="按非训练日过"))
        repo.tokenStore.saveCredentials(AuthCredentials(server!!.url,"other","mobile_account",null,null,"another").verified(id,principal="another"))
        Assert.assertEquals(0,repo.flushPendingSessions().syncedCount)
        Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        Assert.assertEquals(1,repo.db.dayDao().list(owner).size)
        Assert.assertTrue(server!!.log.none { it.path.startsWith("/api/mobile/") && it.path != "/api/mobile/profiles" })
    }

    @Test fun lostStartReplyRetriesSameIdAndCannotReviveOldCourse() = runBlocking {
        var seen = ""
        var retry = false
        setup { req ->
            val body = dayJson.parseToJsonElement(req.body).jsonObject
            val event = dayJson.decodeFromJsonElement(DayEvent.serializer(),body.getValue("event"))
            if (!retry) {
                seen = event.id
                error("模拟已收件但回应丢失")
            }
            check(event.id == seen && body["offline"].toString() == "true")
            val state = blankDay().copy(starts=listOf(Start(seen,"row","batch","",false,1,1)))
            200 to """{"ok":true,"status":"duplicate","activeCourseRecordIds":["new"],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
        }
        val id1 = start()
        Assert.assertEquals(seen,id1)
        repo.db.courseDao().upsertAll(listOf(course.copy(courseRecordId="new",batchId="reissued")))
        retry = true
        Assert.assertEquals(1,repo.flushPendingSessions().syncedCount)
        Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        Assert.assertNull(repo.db.courseDao().getByRecordId("row"))
        Assert.assertFalse(repo.stillPlayable(id,"row","hash",id1))
        val newer = repo.db.courseDao().getByRecordId("new")!!
        val v = repo.requireDay(id)
        Assert.assertTrue(runCatching { repo.startChecked(newer,DayAnswers(v.identity,safetyChecked=true)) {} }.isFailure)
    }

    @Test fun narrowerRelaxChoiceStopsTimerWithoutAnOverallStop() = runBlocking {
        setup { error("无需联网") }
        val v = repo.requireDay(id)
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            host.onActivity { RelaxTimerService.start(it,id,v.date,60,0,0,"walk30") }
            withTimeout(10_000) { RelaxTimerService.timer.first { it != null } }
            repo.recordDay(v,DayEvent(v.date,decision="按非训练日过",allowedRelax=listOf("breathe")))
            withTimeout(10_000) { RelaxTimerService.timer.first { it == null } }
            val changed = repo.requireDay(id)
            Assert.assertTrue(changed.permitsRelax("breathe"))
            Assert.assertFalse(changed.permitsRelax("walk30"))
        }
    }

    @Test fun timerDoesNotLogActivityAndStopsWhenRestricted() = runBlocking {
        setup { error("计时不应发请求") }
        val v = repo.requireDay(id)
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            host.onActivity { RelaxTimerService.start(it,id,v.date,3,0,0,"walk30") }
            withTimeout(10_000) { RelaxTimerService.timer.first { it?.left == 0 } }
            withTimeout(10_000) { RelaxTimerService.timer.first { it == null } }
            Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
            Assert.assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
            host.onActivity { RelaxTimerService.start(it,id,v.date,60,4,6,"breathe") }
            withTimeout(10_000) { RelaxTimerService.timer.first { it?.phase == "吸气" } }
            repo.recordDay(v,DayEvent(v.date,Symptoms(pain=true),decision="今天不练"))
            withTimeout(10_000) { RelaxTimerService.timer.first { it == null } }
            Assert.assertEquals(1,repo.db.dayDao().list(owner).size)
        }
    }

    @Test fun silentBreathShowsBothDirectionsAndClosingDoesNotReviveTheOldTimer() = runBlocking {
        setup { error("计时不应发请求") }
        val old = repo.prefsStore.prefsFlow.first()
        val date = repo.requireDay(id).date
        val timer = RelaxTimerService.timer
        try {
            repo.prefsStore.update { it.copy(cueVol = 0, breathVol = 0, voiceVol = 92, vibrate = false) }
            ActivityScenario.launch(ComponentActivity::class.java).use { host ->
                host.onActivity { RelaxTimerService.start(it, id, date, 60, 4, 6, "breathe") }
                val inhale = withTimeout(10_000) { timer.first { it?.phase == "吸气" }!! }
                Assert.assertFalse(inhale.soundUnavailable)
                val exhale = withTimeout(10_000) { timer.first { it?.phase == "呼气" }!! }
                Assert.assertFalse(exhale.soundUnavailable)
                Assert.assertTrue(exhale.left < inhale.left)
                host.onActivity {
                    RelaxTimerService.stop(it)
                    Assert.assertNull(timer.value)
                    // 连点启动和关闭，旧启动命令不能重新点亮计时或启动到点提醒。
                    RelaxTimerService.start(it, id, date, 3, 0, 0, "walk30")
                    RelaxTimerService.stop(it)
                }
                Assert.assertNull(withTimeoutOrNull(4_000) { timer.first { it != null } })
                Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
                Assert.assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
            }
        } finally {
            repo.prefsStore.update { old }
        }
    }

    @Test fun staleAlarmAndStopSignalsCannotEndOrRestartTheCurrentWalk() = runBlocking {
        setup { error("计时不应发请求") }
        val date = repo.requireDay(id).date
        val timers = RelaxTimerService.timer
        // 直接投递不属于当前计时的原格式广播，避免等待系统闹钟或要求授权。
        val staleKey = android.net.Uri.parse("timer:00000000-0000-4000-8000-000000000001")
        fun stale(context: Context) {
            for (action in listOf("due", "stop", "due"))
                RelaxTimerService.Signal().onReceive(context, Intent(action, staleKey))
        }
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            host.onActivity { RelaxTimerService.start(it, id, date, 60, 0, 0, "walk30") }
            val current = withTimeout(10_000) { timers.first { it?.walking == true }!! }
            host.onActivity {
                val before = checkNotNull(timers.value)
                stale(it)
                Assert.assertEquals(before, timers.value)
            }
            val next = withTimeout(5_000) { timers.first { it != null && it.left < current.left }!! }
            Assert.assertTrue(next.walking && next.left > 0)
            host.onActivity {
                RelaxTimerService.stop(it)
                stale(it)
                Assert.assertNull(timers.value)
            }
            Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
            Assert.assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
        }
    }

    @Test fun changingActiveProfileCancelsWalkEvenWhenOldCacheIsValid() = runBlocking {
        setup { error("计时不应发请求") }
        val date = repo.requireDay(id).date
        ActivityScenario.launch(ComponentActivity::class.java).use { host ->
            host.onActivity { RelaxTimerService.start(it,id,date,60,0,0,"walk30") }
            withTimeout(10_000) { RelaxTimerService.timer.first { it?.walking == true } }
            repo.prefsStore.setActiveProfileId("other")
            withTimeout(10_000) { RelaxTimerService.timer.first { it == null } }
            Assert.assertEquals(date,repo.requireDay(id).date)
            Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
        }
    }

    // 加 -e requireScreenOff true 时，请本人先允许精确闹钟，计时开始后熄屏，等测试结束再解锁。
    @Test fun backgroundWalkEndsOnce() = runBlocking {
        setup { error("计时不应发请求") }
        val date = repo.requireDay(id).date
        val dark = InstrumentationRegistry.getArguments().getString("requireScreenOff") == "true"
        val seconds = if (dark) 40 else 9
        val power = app.getSystemService(PowerManager::class.java)
        // 记录实际熄屏区间。休眠时协程可能暂停，不能靠轮询累加时长。
        val offSince = AtomicLong()
        val screen = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                offSince.set(if (intent.action == Intent.ACTION_SCREEN_OFF) SystemClock.elapsedRealtime() else 0L)
            }
        }
        if (dark) ContextCompat.registerReceiver(app, screen, IntentFilter(Intent.ACTION_SCREEN_OFF).apply {
            addAction(Intent.ACTION_SCREEN_ON)
        }, ContextCompat.RECEIVER_NOT_EXPORTED)
        try {
            ActivityScenario.launch(ComponentActivity::class.java).use { host ->
                val timer = RelaxTimerService.timer
                if (!dark) {
                    // 旧计时先到期，不能让新计时提前结束或消失。
                    host.onActivity { RelaxTimerService.start(it,id,date,3,0,0,"walk30") }
                    withTimeout(10_000) { timer.first { it != null && it.left in 1..3 } }
                }
                val start = SystemClock.elapsedRealtime()
                host.onActivity { RelaxTimerService.start(it,id,date,seconds,0,0,"walk30") }
                val current = withTimeout(10_000) { timer.first { it != null && it.left > 3 }!! }
                if (dark) Assert.assertTrue("请先允许独立测试包使用精确闹钟", current.exactEnd)
                host.onActivity { check(it.moveTaskToBack(true)) }
                var ends = 0
                withTimeout((seconds + 15L) * 1000) {
                    timer.takeWhile { it != null }.collect { tick ->
                        if (tick == null || tick.left != 0) return@collect
                        ends++
                        val now = SystemClock.elapsedRealtime()
                        val elapsed = now - start
                        Assert.assertEquals("到时间了", tick.phase)
                        Assert.assertEquals(Lifecycle.State.CREATED, host.state)
                        Assert.assertTrue("到点实际耗时 ${elapsed}ms", elapsed in (seconds * 1000L)..((seconds + 5L) * 1000))
                        if (dark) {
                            val off = offSince.get()
                            Assert.assertFalse("到点时须保持熄屏", power.isInteractive)
                            Assert.assertTrue("到点前须连续熄屏至少 5 秒", off > 0 && now - off >= 5000)
                            android.util.Log.i("YangXiaTimerTest", "elapsedMs=$elapsed screenOffMs=${now - off}")
                        }
                    }
                }
                Assert.assertEquals("应只出现一次到点提示", 1, ends)
                Assert.assertTrue(repo.db.dayDao().list(owner).isEmpty())
                Assert.assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
                Assert.assertTrue(server!!.log.none { it.path.startsWith("/api/mobile/") && it.path != "/api/mobile/profiles" })
            }
        } finally {
            if (dark) app.unregisterReceiver(screen)
        }
    }

    @Test fun lowerVersionReceiptKeepsQueueUntilFreshTodayAndPreservesEarlierLimits() = runBlocking {
        setup {
            200 to """{"ok":true,"status":"duplicate","activeCourseRecordIds":[],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(blankDay())}}"""
        }
        val old = blankDay().copy(medicalIds=listOf("known"))
        val cache = dayFixture(id,"a18",owner,old).cache.copy(version=20)
        repo.db.dayDao().store(cache)
        repo.recordDay(repo.requireDay(id),DayEvent(old.date,decision="照常"))
        Assert.assertEquals(0,repo.flushPendingSessions().syncedCount)
        Assert.assertEquals(1,repo.db.dayDao().list(owner).size)
        Assert.assertTrue(runCatching { repo.requireDay(id) }.isFailure)
        val ledger = DayLedger(repo.db,repo.dayRules)
        val fresh = com.yangxia.app.network.MobileTodayResponse(
            profile=com.yangxia.app.network.MobileTodayProfileDto(id=id,age="a18",timezone=cache.timezone,version=3),
            canCollectDayEvents=true,serverNow=Instant.now().toString(),
            readiness=dayJson.parseToJsonElement(cache.spec).jsonObject,
            dayState=dayJson.parseToJsonElement(dayJson.encodeToString(blankDay())).jsonObject)
        Assert.assertFalse(ledger.today(id,owner,fresh,false))
        Assert.assertEquals(20,repo.db.dayDao().cache(id)!!.version)
        Assert.assertTrue(ledger.today(id,owner,fresh,true))
        Assert.assertEquals(3,repo.db.dayDao().cache(id)!!.version)
        Assert.assertTrue(repo.requireDay(id).restoreReview)
        Assert.assertTrue(repo.requireDay(id).state.cannotStart)
        ledger.today(id,owner,fresh.copy(serverNow=Instant.now().toString(),
            dayState=dayJson.parseToJsonElement(dayJson.encodeToString(old)).jsonObject),true)
        Assert.assertFalse(repo.requireDay(id).restoreReview)
        Assert.assertEquals(listOf("known"),repo.requireDay(id).state.medicalIds)
    }

    @Test fun switchingIdentityOnSameProfileCannotHideOfflineStop() = runBlocking {
        setup { error("不应交给新身份") }
        val v = repo.requireDay(id)
        repo.recordDay(v,DayEvent(v.date,Symptoms(chest=true),decision="今天不练"))
        val other = AuthCredentials(server!!.url,"other","mobile_account",null,null,"other").verified(id,principal="other")
        repo.tokenStore.saveCredentials(other)
        repo.db.dayDao().store(dayFixture(id,"a18",other.owner(id)).cache)
        val why = runCatching { repo.requireDay(id) }.exceptionOrNull()?.message.orEmpty()
        Assert.assertTrue(why.contains("原身份"))
        Assert.assertFalse(why.contains("胸"))
        Assert.assertEquals(1,repo.db.dayDao().list(owner).size)
        Assert.assertEquals(0,repo.flushPendingSessions().syncedCount)
        Assert.assertTrue(server!!.log.none { it.path.startsWith("/api/mobile/") && it.path != "/api/mobile/profiles" })
    }

    @Test fun forwardRefreshAfterIdentitySwitchAcceptsVerifiedReleaseButRollbackRequiresOriginalId() = runBlocking {
        setup { error("只使用本地合成回应") }
        val ledger = DayLedger(repo.db,repo.dayRules)
        val other = AuthCredentials(server!!.url,"other","mobile_account",null,null,"other").verified(id,principal="other")
        val old = blankDay().copy(medicalIds=listOf("original"))
        val cache = dayFixture(id,"a18",owner,old).cache.copy(version=20)
        suspend fun switch() {
            repo.db.dayDao().store(cache)
            ledger.holdBeforeSwitch(emptyList())
            repo.db.dayDao().clearCache()
            repo.tokenStore.saveCredentials(other)
        }
        suspend fun fresh(version:Int, state:DayState) {
            ledger.today(id,other.owner(id),com.yangxia.app.network.MobileTodayResponse(
                profile=com.yangxia.app.network.MobileTodayProfileDto(id=id,age="a18",timezone=cache.timezone,version=version),
                canCollectDayEvents=true,serverNow=Instant.now().toString(),
                readiness=dayJson.parseToJsonElement(cache.spec).jsonObject,
                dayState=dayJson.parseToJsonElement(dayJson.encodeToString(state)).jsonObject),true)
        }
        switch()
        fresh(21,blankDay())
        Assert.assertTrue(repo.requireDay(id).restoreReview)
        fresh(22,blankDay().copy(proofIds=listOf("original")))
        Assert.assertFalse(repo.requireDay(id).state.cannotStart)
        switch()
        fresh(3,blankDay().copy(medicalIds=listOf("unrelated")))
        Assert.assertTrue(repo.requireDay(id).restoreReview)
        fresh(22,blankDay().copy(proofIds=listOf("unrelated")))
        Assert.assertTrue(repo.requireDay(id).restoreReview)
        fresh(23,blankDay().copy(proofIds=listOf("original")))
        Assert.assertFalse(repo.requireDay(id).state.cannotStart)
    }

    @Test fun overlappingRefreshCannotSkipHeldRestrictionsAfterLogoutOrUpgrade() = runBlocking {
        setup { error("仅核对本地合成快照") }
        val ledger = DayLedger(repo.db,repo.dayRules)
        for (prior in listOf(owner, "account|http://old|name")) {
            val cache = dayFixture(id,"a18",prior,blankDay().copy(medicalIds=listOf("original"))).cache
            repo.db.dayDao().clearHolds()
            repo.db.dayDao().store(cache)
            ledger.holdBeforeSwitch(emptyList())
            repo.db.dayDao().clearCache()
            suspend fun refresh(authoritative: Boolean) = ledger.today(id,owner,com.yangxia.app.network.MobileTodayResponse(
                profile=com.yangxia.app.network.MobileTodayProfileDto(id=id,age="a18",timezone=cache.timezone,version=cache.version),
                canCollectDayEvents=true,serverNow=Instant.now().toString(),
                readiness=dayJson.parseToJsonElement(cache.spec).jsonObject,
                dayState=dayJson.parseToJsonElement(dayJson.encodeToString(blankDay())).jsonObject),authoritative)
            refresh(false)
            Assert.assertTrue(repo.requireDay(id).restoreReview)
            Assert.assertTrue(repo.requireDay(id).state.cannotStart)
            Assert.assertEquals(1,repo.db.dayDao().holds(id).size)
            refresh(true)
            Assert.assertTrue(repo.requireDay(id).state.cannotStart)
            Assert.assertEquals(if (prior == owner) 0 else 1,repo.db.dayDao().holds(id).size)
        }
    }

    @Test fun offlineLogoutKeepsPendingStopAndErasesReadableCopies() = runBlocking {
        setup { error("离线") }
        val v = repo.requireDay(id)
        repo.recordDay(v,DayEvent(v.date,Symptoms(chest=true),decision="今天不练"))
        server!!.close()
        Assert.assertFalse(repo.logout())
        Assert.assertTrue(repo.tokenStore.readState() is CredentialState.Empty)
        Assert.assertTrue(repo.db.profileDao().listAll().isEmpty())
        Assert.assertTrue(repo.db.courseDao().listByProfile(id).isEmpty())
        Assert.assertEquals(1,repo.db.dayDao().list(owner).size)
        Assert.assertEquals(1,repo.db.dayDao().holds(id).size)
        Assert.assertFalse(id in repo.prefsStore.lookOkFlow.first())
    }

    @Test fun everySnapshotChecksPriorRestrictionsEvenAfterVersionCatchesUp() = runBlocking {
        setup { error("只使用本地合成回应") }
        val ledger = DayLedger(repo.db,repo.dayRules)
        val old = blankDay().copy(medicalIds=listOf("original"))
        val cache = dayFixture(id,"a18",owner,old).cache.copy(version=20)
        fun raw(state:DayState) = dayJson.parseToJsonElement(dayJson.encodeToString(state)).jsonObject
        suspend fun today(version:Int,state:DayState) {
            ledger.today(id,owner,com.yangxia.app.network.MobileTodayResponse(
                profile=com.yangxia.app.network.MobileTodayProfileDto(id=id,age="a18",timezone=cache.timezone,version=version),
                canCollectDayEvents=true,serverNow=Instant.now().toString(),
                readiness=dayJson.parseToJsonElement(cache.spec).jsonObject,dayState=raw(state)),true)
        }
        suspend fun ack(version:Int,state:DayState) {
            check(ledger.ack(id,owner,com.yangxia.app.network.SessionSyncResponse(ok=true,status="duplicate",
                canCollectDayEvents=true,profileVersion=version,serverNow=Instant.now().toString(),dayState=raw(state))))
        }
        for (version in listOf(20,21)) {
            repo.db.dayDao().store(cache)
            today(version,blankDay())
            Assert.assertTrue(repo.requireDay(id).restoreReview)
            ack(version+1,blankDay().copy(proofIds=listOf("other")))
            Assert.assertTrue(repo.requireDay(id).restoreReview)
            ack(version+2,blankDay().copy(proofIds=listOf("original")))
            Assert.assertFalse(repo.requireDay(id).state.cannotStart)
            repo.db.dayDao().store(cache)
            ack(version,blankDay())
            Assert.assertTrue(repo.requireDay(id).restoreReview)
            today(version+1,blankDay().copy(proofIds=listOf("original")))
            Assert.assertFalse(repo.requireDay(id).state.cannotStart)
        }
        repo.db.dayDao().store(cache.copy(state=dayJson.encodeToString(blankDay().copy(blocked=true,decision="今天不练"))))
        ack(21,blankDay())
        Assert.assertTrue(repo.requireDay(id).restoreReview)
        val conflict = blankDay().copy(conflict=true,conflictIds=listOf("old-start"))
        repo.db.dayDao().store(cache.copy(state=dayJson.encodeToString(conflict)))
        today(21,blankDay())
        Assert.assertTrue(repo.requireDay(id).restoreReview)
        today(22,blankDay().copy(proofIds=listOf("old-start")))
        Assert.assertFalse(repo.requireDay(id).state.cannotStart)
    }
}
