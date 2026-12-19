package com.yangxia.app

import com.yangxia.app.service.finishedIndices
import androidx.activity.ComponentActivity
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.storage.*
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.*
import org.junit.runner.RunWith
import java.time.Instant
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** grip-pair.json 来自核心库 day.test.ts 的 lesson，成人徒手第 2 周 D 日，分别导出原课和 grip。
 * 只在隔离包中运行。保留原课和替换课两份真实快照，只缩短测试用时间轴，避免整节播放。
 */
@RunWith(AndroidJUnit4::class)
class GripDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val app = inst.targetContext
    private val id = "00000000-0000-4000-8000-00000000000e"
    private val product = "18-39岁-纯徒手版"
    private val bus = WorkoutPlaybackBus
    private lateinit var vm: AppViewModel
    private lateinit var repo: YangXiaRepository
    private var original: DevicePrefs? = null
    private var server: ConsentFlowDeviceTest.FakeServer? = null
    @Volatile private var reply: ((ConsentFlowDeviceTest.Req) -> Pair<Int,String>)? = null

    private fun asset(name: String) = inst.context.assets.open(name).bufferedReader().use {
        dayJson.parseToJsonElement(it.readText()).jsonObject
    }

    private fun row(raw: JsonElement): CachedCourseEntity {
        val c = dayJson.decodeFromJsonElement(CourseDto.serializer(), raw)
        val variant = c.source.variant.orEmpty()
        val key = "d-" + variant.ifEmpty { "normal" }
        val env = DeliveryEnvelopeDto(profileId=id, week=2, day="D", snapshotHash=key, course=c,
            checks=listOf(PreSessionCheckDto(kind="readiness")))
        // 第一个动作已完成一组，第 3 项还没开始。在两拍间通过真实暂停入口换动作。
        val count = c.allItems().size
        val beats = List(count * c.blocks.single().rounds!!) { i ->
            val item = i % count
            TimelineEventDto(time=i*90.0, beatDur=0.01, state="action", itemIndex=item, cueType="rep",
                isSetFinalRep=true, phaseGroup="ex-$item-set-${i / count + 1}")
        }
        val stages = beats.mapIndexed { i,e -> StageDto(e.phaseGroup,"测试",firstEventIdx=i) }
        val plan = PlayerPlanResultDto(c, PlaybackSettingsDto(), timeline=TimelineDto(beats,stages,beats.last().time + 30), units=c.units())
        return CachedCourseEntity(key,id,c.id,c.name,1,2,"D",false,key,dayJson.encodeToString(env),
            dayJson.encodeToString(plan),"active",null,"t",batchId="batch",variant=variant)
    }

    @Before fun setup() {
        Assume.assumeTrue(app.packageName != "com.yangxia.app")
        repo = YangXiaRepository(app)
        val profile = CachedProfileEntity(id,"样例","a18",product,true,false,null,null,"t")
        val pair = asset("grip-pair.json")
        val rows = listOf(row(pair.getValue("normal")), row(pair.getValue("grip")))
        val spec = asset("data/rules.json").getValue("readiness").jsonObject
            .getValue("byProduct").jsonObject.getValue(product).jsonObject
        val rules = JsonObject(spec + ("version" to JsonPrimitive(1)))
        runBlocking {
            check(repo.isEmptyFixture())
            original = repo.prefsStore.prefsFlow.first()
            // 没设置回执时假服务直接断开，沿用离线用例。
            val srv = ConsentFlowDeviceTest.FakeServer { if (it.path == "/api/mobile/profiles") directory(id) else reply?.invoke(it) ?: error("离线") }
            server = srv
            val creds = AuthCredentials(srv.url,"sample","mobile_account",null,null,"test").verified(id)
            repo.tokenStore.saveCredentials(creds)
            repo.db.profileDao().upsert(profile)
            repo.db.courseDao().upsertAll(rows)
            repo.db.dayDao().store(dayFixture(id,"a18",creds.owner(id)).cache.copy(spec=rules.toString()))
            repo.prefsStore.setLookOk(id,true)
            repo.prefsStore.update { it.copy(activeProfileId=id,useServerPrecomputed=true,forceOfflineVoice=true,
                vibrate=false,voiceVol=0,cueVol=0,breathVol=0) }
        }
        rule.activityRule.scenario.onActivity { vm = ViewModelProvider(it)[AppViewModel::class.java] }
        rule.setContent {
            val screen by vm.screen.collectAsState()
            val day by vm.dayScreen.collectAsState()
            val busy by vm.busy.collectAsState()
            val state by bus.state.collectAsState()
            val prompt by vm.gripPrompt.collectAsState()
            val summarySetsDone by vm.summarySetsDone.collectAsState()
            YangXiaTheme {
                when (screen) {
                    AppScreen.TODAY -> TodayScreen(listOf(profile),profile,true,rows,emptyList(),null,busy,null,null,
                        {},{},{},{}, dayActions=DayActions(day,vm.repo.dayRules,vm::saveDay,vm::answerDay,vm::startCourse,{},
                            append = vm::appendSafety, writes = vm.dayWrites))
                    AppScreen.WORKOUT -> WorkoutScreen(state,emptyMap(),emptyMap(),{bus.togglePause(app)},{},{},vm::finishWorkoutEarly,vm::stopForGrip)
                    AppScreen.SUMMARY -> if (state.course != null) SummaryScreen(
                        profileCode = "样例", course = state.course!!, initialSetsDone = summarySetsDone,
                        busy = busy, endedEarly = state.early, gripText = state.remainingGripText(),
                        gripPrompt = prompt, onAdvanceGrip = vm::advanceGrip,
                        onSubmit = { _,_,_,_ -> }, onDiscard = {},
                    )
                    else -> Unit
                }
            }
        }
        rule.answerSafety()
        rule.onNodeWithTag("day-arrange").performScrollTo().performClick()
    }

    @After fun clean() {
        server?.close()
        if (!::repo.isInitialized) return
        original?.let { prefs ->
            bus.abortAndStop(app)
            runBlocking {
                repo.tokenStore.clearToken()
                repo.clearFixture()
                repo.prefsStore.update { prefs }
            }
        }
        repo.quickJsProvider.close()
    }

    private fun play(tag: String) {
        rule.onNodeWithTag("day-version-$tag").performScrollTo().performClick()
        startAndPause()
    }

    // Espresso 会等待界面空闲，持续更新的播放时钟可能让“暂停”一直排队。
    // 在点击开练前订阅真实播放状态，等第一拍完整结束后走播放器的暂停命令。
    // 按钮的点击转发另在布局测试核对。这里不改时钟、已播事件或完成组数。
    private fun startAndPause() = runBlocking {
        rule.onNodeWithTag("warmup-confirm").performScrollTo().performClick()
        val paused = async(Dispatchers.Default) {
            withTimeout(20_000) {
                bus.state.first { it.status == WorkoutPhaseStatus.PLAYING &&
                    it.playedEventIndices == listOf(0) && it.finishedIndices() == listOf(0) }
                bus.togglePause(app)
                bus.state.first { it.status == WorkoutPhaseStatus.PAUSED }
            }
        }
        rule.onNodeWithTag("day-start").assertIsEnabled().performScrollTo().performClick()
        check(paused.await().playedEventIndices == listOf(0))
    }

    @Test fun preselectedGripUsesItsOwnRecordAndDose() {
        play("grip")
        val st = bus.state.value
        check(st.courseRecordId=="d-grip" && st.courseSnapshotHash=="d-grip")
        val c = checkNotNull(st.course)
        check(c.source.variant=="grip" && c.source.day=="D")
        val item = c.allItems()[2]
        check(item.exercise=="superman" && item.reps==15 && item.tempo?.up==1.0 && item.tempo?.down==1.0 && item.tempo?.top==null)
        check(st.remainingGripText()==null)
        rule.onNodeWithText("停播，保留已练部分").assertDoesNotExist()
        val start = runBlocking { repo.requireDay(id).state.starts.single() }
        check(start.variant=="grip" && start.courseRecordId==st.courseRecordId)
    }

    @Test fun settingsPreserveAnUnwrittenDayReportUntilRetryButLogoutClearsIt() {
        // 模拟当天选择尚未写入本机。用真实页面、登录和退出流程核对它的生命周期。
        val identity = checkNotNull(vm.dayScreen.value.view).identity
        val choice = DaySelection(setOf("pain"), null, "D")
        rule.runOnIdle { vm.dayWrites.selections[identity] = choice }
        rule.onNodeWithTag("day-retry").assertIsEnabled()
        rule.runOnIdle { vm.openSettings() }
        rule.waitForIdle()
        check(vm.screen.value == AppScreen.SETTINGS)
        rule.runOnIdle { vm.backToToday() }
        rule.onNodeWithTag("day-retry").assertIsEnabled()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        check(vm.dayWrites.selections[identity] == choice)
        rule.runOnIdle { vm.logout() }
        rule.waitUntil(10_000) { vm.screen.value == AppScreen.CONNECT && !vm.busy.value }
        check(vm.dayWrites.selections.isEmpty())
    }

    @Test fun returnToTodayRechecksAndPlaysReservedCourseOnce() {
        val submitted = CountDownLatch(1)
        val release = CountDownLatch(1)
        reply = { req ->
            check(req.path == "/api/mobile/day-events")
            val body = dayJson.parseToJsonElement(req.body).jsonObject
            val event = dayJson.decodeFromJsonElement(DayEvent.serializer(),body.getValue("event"))
            val state = blankDay().copy(starts=listOf(Start(event.id,"d-normal","batch","",false,1,1)))
            submitted.countDown()
            check(release.await(12,TimeUnit.SECONDS))
            201 to """{"ok":true,"status":"accepted","activeCourseRecordIds":["d-normal","d-grip"],"canCollectDayEvents":true,"profileVersion":3,"serverNow":"${Instant.now()}","dayState":${dayJson.encodeToString(state)}}"""
        }
        try {
            rule.onNodeWithTag("day-version-").performScrollTo().performClick()
            rule.onNodeWithTag("warmup-confirm").performScrollTo().performClick()
            rule.onNodeWithTag("day-start").assertIsEnabled().performScrollTo().performClick()
            check(submitted.await(12,TimeUnit.SECONDS))
            rule.runOnIdle { vm.openSettings() }
            rule.waitUntil(5_000) { rule.onAllNodesWithTag("day-safe").fetchSemanticsNodes(atLeastOneRootRequired = false).isEmpty() }
            rule.runOnIdle { vm.backToToday() }
        } finally {
            release.countDown()
        }
        rule.waitUntil(10_000) { !vm.busy.value }
        check(vm.screen.value == AppScreen.TODAY && !bus.isActiveWorkout())
        server?.close()
        val reserved = runBlocking {
            check(repo.db.dayDao().ticket(id,repo.tokenStore.loadCredentials()!!.owner(id)) != null)
            repo.requireDay(id).state.starts.single().id
        }
        rule.answerSafety()
        rule.onNodeWithTag("day-arrange").performScrollTo().performClick()
        rule.waitUntil(5_000) { rule.onAllNodes(hasTestTag("warmup-confirm") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        startAndPause()
        check(bus.state.value.startEventId == reserved)
        runBlocking {
            check(repo.db.dayDao().ticket(id,repo.tokenStore.loadCredentials()!!.owner(id)) == null)
            check(repo.requireDay(id).state.starts.single().id == reserved)
        }
    }

    @Test fun reopeningAfterManualRoundDoesNotOfferTheFirstRoundAgain() {
        play("")
        rule.onNodeWithText("停播，保留已练部分").performClick()
        rule.waitUntil(8_000) { vm.gripPrompt.value != null }
        rule.onNodeWithTag("grip-open").performScrollTo().performClick()
        rule.waitUntil(5_000) { vm.gripPrompt.value?.index == 0 }
        rule.onNodeWithTag("grip-next").performScrollTo().performClick()
        rule.waitUntil(5_000) { vm.gripPrompt.value?.index == 1 }
        val checkpoint = checkNotNull(repo.checkpointStore.load())
        check(!checkpoint.canResume && checkpoint.progress.early && checkpoint.progress.gripStopped)
        check(checkpoint.progress.endedAtIso != null)
        rule.runOnIdle { vm.closeGrip() }
        // 先重建界面，再只从文件恢复，两次都只能核对实际已练部分。
        for (cold in listOf(false, true)) {
            if (cold) rule.runOnIdle { bus.resetToIdle() }
            ActivityScenario.launch(ComponentActivity::class.java).use { host ->
                lateinit var next: AppViewModel
                host.onActivity { next = ViewModelProvider(it)[AppViewModel::class.java] }
                rule.waitUntil(8_000) { next.screen.value == AppScreen.SUMMARY && !next.busy.value }
                check(next.gripPrompt.value == null)
                check(bus.state.value.gripStopped && bus.state.value.early)
                check(bus.state.value.endedAtIso == checkpoint.progress.endedAtIso)
            }
        }
    }

    @Test fun pauseAndReplaceKeepsPlayedSetsWithoutCountingRows() {
        play("")
        val paused = bus.state.value
        check(paused.courseRecordId=="d-normal")
        check(paused.remainingGripText().orEmpty().contains("超人式"))
        check(paused.copy(playedEventIndices=paused.plan!!.timeline.events.indices.toList()).remainingGripText()==null)
        rule.onNodeWithText("停播，保留已练部分").performClick()
        rule.waitUntil(8_000) { vm.screen.value==AppScreen.SUMMARY }
        val ended = bus.state.value
        check(ended.early && ended.status==WorkoutPhaseStatus.COMPLETED && ended.playedEventIndices==listOf(0))
        check(ended.remainingGripText().orEmpty().contains("超人式"))
        rule.waitUntil(5_000) { vm.gripPrompt.value != null }
        val guide = vm.gripPrompt.value!!.guide
        check(guide.rounds.size == 3 && guide.rounds[0].first().exercise == "pushup")
        check(guide.rounds.all { moves -> moves.single { it.exercise == "superman" }.reps == 15 })
        check(guide.rest == 90)
        rule.onNodeWithTag("grip-open").performScrollTo().performClick()
        rule.waitUntil(5_000) { vm.gripPrompt.value?.index == 0 }
        rule.onNodeWithText("替换划船 → 超人式 · 15 次", substring = true).assertExists()
        rule.onNodeWithTag("grip-next").performScrollTo().performClick()
        rule.waitUntil(5_000) { vm.gripPrompt.value?.index == 1 }
        runBlocking {
            val day = repo.requireDay(id)
            val rows = repo.db.courseDao().listByProfile(id)
            check(gripRemainder(ended.copy(jumped = true),day,rows) == null)
            check(gripRemainder(ended,day,rows.map { if (it.variant == "grip") it.copy(batchId="other") else it }) == null)
            check(gripRemainder(ended,day.copy(state=day.state.copy(blocked=true)),rows) == null)
            val halfRow = ended.copy(elapsedSec=180.001,playedEventIndices=listOf(0,1,2))
            check(halfRow.finishedIndices() == listOf(0,1))
            val later = checkNotNull(gripRemainder(halfRow,day,rows))
            check(later.interrupted && later.rounds.first().first().exercise == "glute-bridge")
            check(later.rounds.first().none { it.exercise == "superman" })
            repo.db.courseDao().markInvalidated(listOf("d-grip"),"已作废","t2")
        }
        rule.waitUntil(5_000) { vm.gripPrompt.value == null }
        rule.onNodeWithTag("grip-next").assertDoesNotExist()
        rule.runOnIdle { vm.submitSummary(emptyList(),"正好","",emptyMap()) }
        rule.waitUntil(15_000) { vm.screen.value==AppScreen.TODAY && !vm.busy.value }
        runBlocking {
            val saved = repo.db.pendingSessionDao().listAll().single()
            check(saved.startEventId==ended.startEventId && saved.courseRecordId=="d-normal" && saved.completed==false)
            check(dayJson.parseToJsonElement(saved.sessionJson).jsonObject.getValue("edited").jsonPrimitive.boolean)
            val items = dayJson.parseToJsonElement(saved.sessionJson).jsonObject.getValue("items").jsonArray.map { it.jsonObject }
            check(items.first().getValue("setsDone").jsonPrimitive.int==1)
            val row = items.single { it.getValue("exercise").jsonPrimitive.content=="table-row" }
            check(row.getValue("setsDone").jsonPrimitive.int==0 && row.getValue("skipped").jsonPrimitive.boolean)
            check(items.none { it.getValue("exercise").jsonPrimitive.content=="superman" })
            check(!repo.stillPlayable(id,"d-normal",ended.courseSnapshotHash,ended.startEventId))
        }
    }
}
