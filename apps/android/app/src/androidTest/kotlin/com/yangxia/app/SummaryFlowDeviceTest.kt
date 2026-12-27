package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import com.yangxia.app.storage.WorkoutCheckpointStore
import com.yangxia.app.storage.WorkoutSessionRecord
import com.yangxia.app.storage.PendingSessionEntity
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.SeniorPolicy
import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.ui.AppScreen
import com.yangxia.app.ui.AppViewModel
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SummaryFlowDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private val split = CourseDto(
        id = "test-summary", name = "样例",
        coaching = CoachingDto(part = PartDto(1, 2)),
        blocks = listOf(CourseBlockDto(items = listOf(CourseItemDto(name = "样例动作", sets = 1)))),
    )

    private fun fullyVisible(tag: String) {
        val node = rule.onNodeWithTag(tag).performScrollTo().assertIsDisplayed().fetchSemanticsNode()
        assertTrue("$tag 未完整显示", node.size.height > 0 && node.boundsInRoot.height >= node.size.height - 1f)
    }

    private fun requestDiscard() {
        val choice = rule.onNodeWithText("不保存")
        if (!choice.isDisplayed()) choice.performScrollTo()
        choice.assertIsEnabled().performClick()
        rule.onNodeWithText("确认不保存").assertIsDisplayed()
    }

    private fun toggleDetails() {
        rule.onNodeWithTag("summary-details").performScrollTo().performClick()
    }

    @Test fun returningFromDiscardKeepsTheAnswersAndAllowsOneRealSave() {
        var saves = 0
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split, listOf(1), false, endedEarly = true,
                    onSubmit = { _, feel, note, _ ->
                        assertEquals("吃力", feel)
                        assertEquals("样例备注", note)
                        saves++
                    },
                    onDiscard = { error("返回总结不能丢掉记录") })
            }
        }
        rule.onNodeWithText("吃力").performScrollTo().performClick()
        rule.onNodeWithTag("summary-note").assertDoesNotExist()
        toggleDetails()
        rule.onNodeWithTag("summary-note").performScrollTo().performTextReplacement("样例备注")
        toggleDetails()
        rule.onNodeWithTag("summary-note").assertDoesNotExist()
        requestDiscard()
        rule.onNodeWithText("不保存第 1 部分的练习记录？").assertIsDisplayed()
        rule.onNodeWithText("开练记录会保留", substring = true)
            .assertTextContains("无法恢复或补传", substring = true)
            .assertTextContains("即使只练了一部分，也请返回总结按实际情况保存", substring = true)
        rule.onNodeWithText("返回总结").performClick()
        rule.onNodeWithText("确认不保存").assertDoesNotExist()
        rule.runOnIdle { assertEquals(0, saves) }
        val submit = rule.onNodeWithTag("summary-save")
        if (!submit.isDisplayed()) submit.performScrollTo()
        submit.assertIsEnabled().performClick()
        rule.runOnIdle { assertEquals(1, saves) }
    }

    @Test fun discardingAfterMidnightNamesTheOriginalDayAndRequiresFreshConfirmation() {
        var discarded = 0
        val date = androidx.compose.runtime.mutableStateOf<String?>(null)
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split, listOf(1), false, trainingDate = date.value,
                    onSubmit = { _, _, _, _ -> error("不应保存") }, onDiscard = { discarded++ })
            }
        }
        requestDiscard()
        rule.runOnIdle { date.value = "2026-11-02" }
        rule.onNodeWithText("确认不保存").assertDoesNotExist()
        requestDiscard()
        rule.onNodeWithText("原训练日 2026-11-02。开练记录会保留", substring = true).assertIsDisplayed()
        rule.runOnIdle { assertEquals(0, discarded) }
        rule.onNodeWithText("确认不保存").performClick()
        rule.runOnIdle { assertEquals(1, discarded) }
        rule.onNodeWithText("确认不保存").assertDoesNotExist()
    }

    @Test fun savingOrANewSymptomCancelsAnyPendingDiscard() {
        val draft = SummaryDraft()
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split, listOf(1), false, draft = draft,
                    onSubmit = { _, _, _, _ -> error("未点保存") }, onDiscard = { error("不应丢弃") })
            }
        }
        requestDiscard()
        rule.runOnIdle { draft.submitting = true }
        rule.onNodeWithText("确认不保存").assertDoesNotExist()
        rule.onNodeWithText("不保存").assertIsNotEnabled()
        rule.runOnIdle { draft.submissionFailed() }
        rule.onNodeWithText("确认不保存").assertDoesNotExist()
        requestDiscard()
        rule.runOnIdle { draft.symptoms.add("头晕") }
        rule.onNodeWithText("确认不保存").assertDoesNotExist()
        rule.onNodeWithText("不保存").assertDoesNotExist()
    }

    @Test fun splitSummaryAtDoubleFontShowsNoteAndBothActionsWithoutClipping() {
        var saved = false
        rule.setContent {
            YangXiaTheme {
                CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 2f)) {
                    Box(Modifier.size(320.dp, 600.dp)) {
                        SummaryScreen("样例", split, listOf(1), false,
                            onSubmit = { _, _, _, _ -> saved = true }, onDiscard = {},
                            nextPartMinutes = 21, onSubmitAndContinue = { _, _, _, _ -> error("不应继续") })
                    }
                }
            }
        }
        rule.onNodeWithText("正好").performScrollTo().performClick()
        toggleDetails()
        fullyVisible("summary-note")
        val note = rule.onNodeWithTag("summary-note").fetchSemanticsNode()
        val bottom = rule.onNodeWithTag("summary-bottom").fetchSemanticsNode()
        assertTrue("备注被操作栏挡住", note.positionInRoot.y + note.size.height <= bottom.positionInRoot.y + 1f)
        fullyVisible("summary-continue")
        for (label in listOf("保存，核对第 2 部分", "约 21 分钟 · 先核对练前条件")) {
            val node = rule.onNodeWithText(label, useUnmergedTree = true).assertIsDisplayed().fetchSemanticsNode()
            val out = mutableListOf<TextLayoutResult>()
            node.config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(out)
            out.single().assertFullText()
        }
        fullyVisible("summary-later")
        rule.onNodeWithText("每部分各存一条练习记录。离线时先存到手机，联网后自动尝试同步。").assertExists()
        rule.onNodeWithTag("summary-later").performClick()
        rule.runOnIdle { assertTrue(saved) }
    }

    private fun beginSummary(state: WorkoutSessionState): AppViewModel {
        lateinit var vm: AppViewModel
        rule.activityRule.scenario.onActivity { activity ->
            vm = ViewModelProvider(activity)[AppViewModel::class.java]
            activity.setContent { Box(Modifier.size(1.dp)) {} }
        }
        rule.waitUntil(10_000) { vm.screen.value != AppScreen.CHECKING && !vm.busy.value }
        rule.runOnIdle {
            // 只模拟进入跟练，不播放、不联网。完成事件之后走真实的总结准备流程。
            val field = AppViewModel::class.java.getDeclaredField("_screen").apply { isAccessible = true }
            @Suppress("UNCHECKED_CAST")
            (field.get(vm) as MutableStateFlow<AppScreen>).value = AppScreen.WORKOUT
            WorkoutPlaybackBus.update { state }
        }
        rule.waitUntil(10_000) { vm.screen.value == AppScreen.SUMMARY }
        return vm
    }

    @Test fun savedSessionWithFailedSupplementDoesNotAskToSaveAgainAfterAcknowledgement() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        try { assumeTrue(repo.isEmptyFixture()) } finally { repo.quickJsProvider.close() }
        val bus = WorkoutPlaybackBus
        assumeTrue(bus.state.value.status == WorkoutPhaseStatus.IDLE)
        val state = WorkoutSessionState(
            profileId = "fixture", originalOwner = "fixture-owner", originalTimezone = "Asia/Shanghai",
            courseRecordId = "record", startEventId = "start", status = WorkoutPhaseStatus.COMPLETED,
            course = split, plan = PlayerPlanResultDto(split, PlaybackSettingsDto(), timeline = TimelineDto()),
        )
        try {
            val vm = beginSummary(state)
            val draft = checkNotNull(vm.summaryFor(state))
            rule.activityRule.scenario.onActivity { activity ->
                activity.setContent {
                    YangXiaTheme {
                        SummaryScreen("样例", split, listOf(0), vm.busy.collectAsState().value, draft = draft,
                            error = vm.error.collectAsState().value, onDiscard = { error("不能丢弃") },
                            onSubmit = { _, _, _, _ -> error("不能重复提交") })
                    }
                }
            }
            // 隔离包中故意放入一个不支持的合成信号，只让不适转交失败。练习仍按原身份离线入队。
            repo.symptomInbox.capture(repo.symptomInbox.prepare(state, "疼痛").copy(label = "无效样例"))
            rule.runOnIdle {
                vm.submitSummary(emptyList(), "正好", "", emptyMap(), draft = draft)
                assertTrue(draft.submitting)
                vm.recordSymptom(draft, "头晕")
            }
            rule.waitUntil(10_000) { draft.warning != null || !vm.busy.value }
            assertNotNull("练习应已保存，补报尚未确认", draft.warning)
            rule.onNodeWithText("练习记录已保存，不用重记", substring = true).assertIsDisplayed()
            rule.onNodeWithText("知道了，返回").performClick()
            rule.waitUntil(10_000) { !vm.busy.value && vm.screen.value != AppScreen.SUMMARY }
            assertNull("不应残留要求重新保存的提示", vm.error.value)
            val queued = runBlocking { repo.db.pendingSessionDao().listAll().single() }
            assertEquals(state.originalOwner, queued.owner)
            assertEquals(state.startEventId, queued.startEventId)
        } finally {
            rule.activityRule.scenario.onActivity { bus.resetToIdle() }
            runBlocking { repo.clearFixture() }
        }
    }

    @Test fun activityRecreationKeepsOnlyThisSessionsAnswersAndDoesNotReopenContinuation() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        try { assumeTrue(repo.isEmptyFixture()) } finally { repo.quickJsProvider.close() }
        val bus = WorkoutPlaybackBus
        assumeTrue(bus.state.value.status == WorkoutPhaseStatus.IDLE)
        val state = WorkoutSessionState(
            profileId = "fixture", originalOwner = "fixture-owner", originalTimezone = "Asia/Shanghai", courseRecordId = "record", startEventId = "start",
            status = WorkoutPhaseStatus.COMPLETED, course = split,
            plan = PlayerPlanResultDto(split, PlaybackSettingsDto(), timeline = TimelineDto()),
        )
        val scenario = rule.activityRule.scenario
        lateinit var vm: AppViewModel
        var saved = false
        fun show() = scenario.onActivity { activity ->
            val retained = ViewModelProvider(activity)[AppViewModel::class.java]
            assertSame(vm, retained)
            val draft = checkNotNull(retained.summaryFor(state))
            activity.setContent {
                YangXiaTheme {
                    SummaryScreen("样例", split, listOf(1), false, draft = draft,
                        onSymptom = { retained.recordSymptom(draft, it) },
                        onSubmit = { symptoms, feel, note, items ->
                            assertEquals(listOf("头晕"), symptoms)
                            assertEquals("吃力", feel)
                            assertEquals("样例备注", note)
                            assertEquals(ITEM_FEELS.first(), items[0]?.feel)
                            saved = true
                        },
                        onDiscard = { error("不应丢弃") }, onSubmitAndContinue = { _, _, _, _ -> error("不应继续") })
                }
            }
        }
        try {
            vm = beginSummary(state)
            show()
            rule.onNodeWithText("吃力").performScrollTo().performClick()
            toggleDetails()
            rule.onNodeWithText(ITEM_FEELS.first()).performScrollTo().performClick()
            rule.onNodeWithTag("summary-note").performScrollTo().performTextReplacement("样例备注")
            rule.onNodeWithText("头晕").performScrollTo().performClick()
            scenario.recreate()
            show()
            rule.onNodeWithTag("summary-note").assertTextContains("样例备注")
            rule.onNodeWithTag("summary-continue").assertDoesNotExist()
            rule.onNodeWithText("不保存").assertDoesNotExist()
            val submit = rule.onNodeWithTag("summary-save")
            if (!submit.isDisplayed()) submit.performScrollTo()
            submit.assertIsEnabled().performClick()
            rule.runOnIdle {
                assertTrue(saved)
                val draft = checkNotNull(vm.summaryFor(state))
                assertNull(vm.summaryFor(state.copy(originalOwner = "other")))
                assertNull(vm.summaryFor(state.copy(profileId = "other")))
                assertNull(vm.summaryFor(state.copy(startEventId = "other")))
                assertNull(vm.summaryFor(state.copy(courseSnapshotHash = "other")))
                vm.discardSummary(draft)
                assertSame(draft, vm.summaryFor(state))
                draft.submitting = true
                vm.submitSummary(emptyList(), "正好", "", emptyMap(), draft = draft)
                assertFalse(vm.busy.value)
                draft.submissionFailed()
                vm.backToToday()
                assertNull(vm.summaryFor(state))
                vm.submitSummary(emptyList(), "正好", "", emptyMap(), continueNextPart = true, draft = draft)
                assertFalse(vm.busy.value)
            }
        } finally {
            scenario.onActivity { bus.resetToIdle() }
            runBlocking {
                repo.persistWorkoutSymptoms()
                repo.clearFixture()
            }
        }
    }

    @Test fun missingLegacyTimezoneDefersOnlyThatOwnerUntilRefresh() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        assumeTrue(repo.isEmptyFixture())
        try {
            val state = WorkoutSessionState(profileId = "test", originalOwner = "original", courseRecordId = "record",
                startEventId = "start", status = WorkoutPhaseStatus.COMPLETED)
            val report = repo.symptomInbox.prepare(state, "头晕").copy(
                reportedAt = java.time.Instant.parse("2026-11-02T15:59:59Z").toEpochMilli(), elapsed = 0)
            repo.symptomInbox.capture(report)
            val days = repo.db.dayDao()
            days.store(dayFixture("test", "a18", "someone-else").cache)
            assertEquals(setOf("test" to "original"), repo.persistWorkoutSymptoms())
            repo.restoreCredentials()
            assertTrue(days.list("someone-else").isEmpty() && days.list("original").isEmpty())
            days.store(dayFixture("test", "a18", "original").cache)
            assertTrue(repo.persistWorkoutSymptoms().isEmpty())
            val saved = days.list("original").single()
            assertEquals(report.id, saved.id)
            assertEquals("2026-11-02", org.json.JSONObject(saved.event).getString("date"))
        } finally {
            repo.clearFixture()
            repo.quickJsProvider.close()
        }
    }

    @Test fun finalBeatDoesNotAllowContinuingWhenASetWasSkippedOrNextPartIsMissing() {
        val done = androidx.compose.runtime.mutableStateOf(0)
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split, listOf(done.value), false,
                    onSubmit = { _, _, _, _ -> }, onDiscard = {},
                    onSubmitAndContinue = if (done.value == 0) { _, _, _, _ -> error("不能续练") } else null)
            }
        }
        rule.onNodeWithText("有未计入的组或轮", substring = true).assertExists()
        rule.onNodeWithTag("summary-continue").assertDoesNotExist()
        rule.runOnIdle { done.value = 1 }
        rule.onNodeWithText("暂时无法核对下一部分", substring = true).assertExists()
        rule.onNodeWithTag("summary-continue").assertDoesNotExist()
        rule.onNodeWithTag("summary-save").assertExists()
    }

    @Test fun missingListDoesNotImplyAllDoneAndAReportSurvivesAnUnsavedAttempt() {
        val draft = SummaryDraft()
        val reported = mutableListOf<String>()
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split.copy(coaching = null), listOf(1), false, draft = draft, followKnown = false,
                    onSubmit = { _, _, _, _ -> draft.submissionFailed() }, onDiscard = { error("不应丢弃") },
                    onSymptom = { reported += it })
            }
        }
        rule.onNodeWithTag("summary-title").assertTextEquals("自动播放结束")
        rule.onNodeWithText("未能核实另做项目清单", substring = true).assertExists()
        rule.onNodeWithText("轻松").performScrollTo().performClick()
        val submit = rule.onNodeWithTag("summary-save")
        if (!submit.isDisplayed()) submit.performScrollTo()
        submit.assertIsDisplayed().assertIsEnabled().performClick()
        rule.onNodeWithText("疼痛").performScrollTo().performClick()
        rule.onNodeWithText("疼痛").assertIsNotEnabled()
        rule.onNodeWithTag("summary-failure").assertTextContains("还没存到这台手机", substring = true)
        rule.onNodeWithTag("summary-save").assertTextEquals("重试保存原记录")
        rule.onNodeWithText("未能核实另做项目清单", substring = true).assertDoesNotExist()
        rule.onNodeWithText("不保存").assertDoesNotExist()
        assertEquals(listOf("疼痛"), reported)
    }

    @Test fun previousDaySummaryNeverOffersToContinueYesterday() {
        val early = androidx.compose.runtime.mutableStateOf(true)
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split, listOf(1), false, trainingDate = "2026-11-02", endedEarly = early.value,
                    onSubmit = { _, _, _, _ -> }, onDiscard = {}, onSubmitAndContinue = { _, _, _, _ -> error("不能续练") })
            }
        }
        rule.onNodeWithTag("summary-early").assertTextContains("回到今天页", substring = true)
        rule.onNodeWithTag("summary-continue").assertDoesNotExist()
        rule.runOnIdle { early.value = false }
        rule.onNodeWithTag("summary-previous").assertTextContains("回到今天页", substring = true)
        rule.onNodeWithText("正好").performScrollTo().performClick()
        rule.onNodeWithTag("summary-save").assertTextEquals("补存 11/02 的练习记录")
        rule.onNodeWithTag("summary-continue").assertDoesNotExist()
        rule.onNodeWithTag("summary-later").assertDoesNotExist()
        rule.onNodeWithTag("summary-save").assertExists()
    }

    @Test fun optionalDetailsDoNotHideMissingSetsOrRequireADefaultFeelingOnRetry() {
        val draft = SummaryDraft()
        var attempts = 0
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("示例", split.copy(coaching = null), listOf(0), false, draft = draft,
                    trainingDate = "2026-11-02", timeLabel = "原训练日 2026-11-02 23:48\n今天 2026-11-04",
                    onSubmit = { _, feeling, _, _ ->
                        assertEquals("轻松", feeling)
                        if (++attempts == 1) draft.submissionFailed()
                    }, onDiscard = { error("不应放弃") })
            }
        }
        rule.onNodeWithTag("summary-status").assertTextContains("还没保存", substring = true)
        rule.onNodeWithTag("summary-time").assertTextContains("今天 2026-11-04", substring = true)
        rule.onNodeWithTag("summary-incomplete").assertTextContains("样例动作 0 / 1 组", substring = true)
        rule.onNodeWithTag("summary-note").assertDoesNotExist()
        rule.onNodeWithTag("summary-save").assertIsNotEnabled()
        rule.onNodeWithText("轻松").performScrollTo().performClick()
        val submit = rule.onNodeWithTag("summary-save")
        if (!submit.isDisplayed()) submit.performScrollTo()
        submit.performClick()
        rule.onNodeWithTag("summary-failure").performScrollTo().assertTextContains("先别退出", substring = true)
        submit.performScrollTo().assertTextEquals("重试保存原记录").performClick()
        rule.runOnIdle { assertEquals(2, attempts) }
    }

    @Test fun queueRetainsEachOriginalTimeUntilItsOwnReceiptAndHidesDetailWithoutVerifiedDay() {
        val first = PendingSessionEntity("key-1", "fixture", "record", "id", "hash", "2026-11-02T15:59:00Z",
            "绝不展示备注", null, null, 0, 0L, owner = "original")
        val second = first.copy(idempotencyKey = "key-2", startedAt = "2026-11-02T16:01:00Z")
        val sessions = androidx.compose.runtime.mutableStateOf(listOf(first, second))
        val zone = androidx.compose.runtime.mutableStateOf<String?>("Asia/Shanghai")
        var requests = 0
        rule.setContent {
            YangXiaTheme {
                PendingPracticeCard(sessions.value, emptyList(), zone.value, false) { requests++ }
            }
        }
        rule.onNodeWithText("2026-11-02 23:59").assertExists()
        rule.onNodeWithText("2026-11-03 00:01").assertExists()
        rule.onNodeWithText("绝不展示备注", substring = true).assertDoesNotExist()
        rule.onNodeWithText("立即同步").performClick()
        rule.runOnIdle { assertEquals(1, requests) }
        rule.onNodeWithText("2026-11-02 23:59").assertExists()
        rule.runOnIdle { sessions.value = listOf(first) }
        rule.onNodeWithText("2026-11-02 23:59").assertExists()
        rule.onNodeWithText("2026-11-03 00:01").assertDoesNotExist()
        rule.runOnIdle { zone.value = null }
        rule.onNodeWithText("2026-11-02 23:59").assertDoesNotExist()
        rule.onNodeWithText("原账号或配对身份", substring = true).assertExists()
        rule.runOnIdle { sessions.value = emptyList() }
        rule.onNodeWithTag("practice-pending").assertDoesNotExist()
    }

    @Test fun endingASplitEarlyDoesNotOfferAnotherSessionOrClaimItWasUploaded() {
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split, listOf(1), false, endedEarly = true,
                    onSubmit = { _, _, _, _ -> error("未提交") }, onDiscard = {},
                    onSubmitAndContinue = { _, _, _, _ -> error("不能续练") })
            }
        }
        rule.onNodeWithTag("summary-early").assertTextEquals("本部分已提前结束，今天不再开练。")
        rule.onNodeWithTag("summary-continue").assertDoesNotExist()
        rule.onNodeWithTag("summary-later").assertDoesNotExist()
        rule.onNodeWithText("正好").performScrollTo().performClick()
        rule.onNodeWithTag("summary-save").assertTextEquals("保存实际记录").assertIsEnabled()
        rule.onNodeWithText("已同步", substring = true).assertDoesNotExist()
    }

    @Test fun submittingLocksAnswersButStillWaitsForLateSymptoms() = runBlocking {
        val draft = SummaryDraft()
        draft.feeling.value = "吃力"
        draft.submitting = true
        rule.setContent {
            YangXiaTheme {
                SummaryScreen("样例", split, listOf(1), false, draft = draft,
                    onSubmit = { _, _, _, _ -> error("重复提交") }, onDiscard = { error("不应丢弃") },
                    onSubmitAndContinue = { _, _, _, _ -> error("不应继续") },
                    onSymptom = { checkNotNull(draft.supplement()).complete(false) })
            }
        }
        rule.onNodeWithText("正好").assertIsNotEnabled()
        toggleDetails()
        rule.onNodeWithText(ITEM_FEELS.first()).assertIsNotEnabled()
        rule.onNodeWithTag("summary-note").assertIsNotEnabled()
        rule.onNodeWithTag("summary-continue").assertIsNotEnabled()
        rule.onNodeWithText("不保存").assertIsNotEnabled()
        val first = checkNotNull(draft.supplement())
        val pending = launch(Dispatchers.Main) { draft.awaitSupplements() }
        rule.onNodeWithText("头晕").performScrollTo().assertIsEnabled().performClick()
        rule.onNodeWithTag("summary-continue").assertDoesNotExist()
        rule.onNodeWithTag("summary-save").assertIsNotEnabled()
        assertFalse(pending.isCompleted)
        first.complete(true)
        rule.waitUntil(5_000) { draft.warning != null }
        rule.onNodeWithText("练习记录已保存，不用重记", substring = true).assertIsDisplayed()
            .assertTextContains("未能确认补报的不适是否都已保存", substring = true)
            .assertTextContains("今天先停练，回原设备的原档案核对", substring = true)
            .assertTextContains("往日情况到网页「评估与复盘 → 周复盘与个人进度」核对原周", substring = true)
        rule.onNodeWithText("知道了，返回").performClick()
        withTimeout(5_000) { pending.join() }
        assertTrue(draft.submitting)
    }

    @Test fun standTightensBeforeAutomaticPlaybackAndRechecksOnReturn() = manualSupervision(stand = true)
    @Test fun balanceTightensBeforeSavingAndRechecksOnReturn() = manualSupervision(stand = false)

    private fun manualSupervision(stand: Boolean) {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(app.packageName != "com.yangxia.app")
        val store = WorkoutCheckpointStore(app)
        val bus = WorkoutPlaybackBus
        check(store.load() == null && bus.state.value.status == WorkoutPhaseStatus.IDLE)
        val course = CourseDto(id = "chair", age = "a65", coaching = CoachingDto(
            seniorGuide = SeniorGuideDto(true, listOf("样例平衡提示")),
            manualStand = ManualStandDto("a65-01-sit-to-stand", "坐站起", 2, 8, 60, 2, CuesDto(how = "样例"), listOf("样例")),
        ))
        val settings = PlaybackSettingsDto()
        val plan = PlayerPlanResultDto(course, settings, timeline = TimelineDto(totalDuration = 1.0))
        val st = WorkoutSessionState(status = if (stand) WorkoutPhaseStatus.PAUSED else WorkoutPhaseStatus.COMPLETED,
            profileId = "fixture", originalOwner = "test", startEventId = "manual", courseRecordId = "chair", courseSnapshotHash = "hash",
            course = course, plan = plan, standPending = stand, standRecheck = 1L, supervision = "solo",
            seniorPolicy = SeniorPolicy(false, true), endedAtIso = if (stand) null else "2026-11-02T00:00:01Z")
        val record = WorkoutSessionRecord(startEventId = st.startEventId, profileId = st.profileId, profileCode = "样例",
            originalOwner = "test", courseRecordId = st.courseRecordId, courseSnapshotHash = "hash", course = course,
            courseJson = com.yangxia.app.day.dayJson.encodeToString(CourseDto.serializer(), course), plan = plan,
            settings = settings, startedAtIso = "2026-11-02T00:00:00Z", initialSupervision = "solo")
        val visit = androidx.compose.runtime.mutableIntStateOf(0)
        val content = if (stand) "改用逐组确认" else "样例平衡提示"
        try {
            store.saveSession(record, st.checkpoint(0))
            bus.update { st }
            rule.setContent {
                val live = bus.state.collectAsState().value
                key(visit.intValue) {
                    YangXiaTheme {
                        if (stand) StandScreen(live) {}
                        else SummaryScreen("样例", course, listOf(), false, draft = remember { SummaryDraft(live) },
                            balancePolicy = live.seniorPolicy, onSubmit = { _, _, _, _ -> }, onDiscard = {})
                    }
                }
            }
            rule.onNodeWithTag("senior-solo").assertExists()
            rule.onNodeWithTag("senior-accompanied").performScrollTo().performClick()
            rule.onNodeWithText(content).assertDoesNotExist()
            assertEquals("solo", store.load()?.progress?.supervision)
            rule.onNodeWithTag("senior-confirm").performScrollTo().performClick()
            rule.onNodeWithText(content).assertExists()
            if (stand) {
                rule.onNodeWithText(content).performScrollTo().performClick()
                rule.onNodeWithText("已坐稳，确认一组").performScrollTo().performClick()
                assertEquals(1, store.load()?.progress?.standSets)
            }
            assertEquals("family", store.load()?.progress?.supervision)
            rule.runOnIdle { visit.intValue++ }
            rule.onNodeWithTag("senior-solo").assertDoesNotExist()
            rule.onNodeWithTag("senior-other").assertDoesNotExist()
            rule.onNodeWithText(content).assertDoesNotExist()
            rule.onNodeWithTag("senior-accompanied").performScrollTo().performClick()
            rule.onNodeWithText(if (stand) "已确认 1 / 2 组" else content).assertExists()
        } finally {
            rule.runOnIdle { bus.resetToIdle() }
            store.clear()
        }
    }

    @Test fun confirmingBreathingOnShortScreenStartsAtTheTopOfTheStandInstructions() {
        val course = CourseDto(age = "a65", coaching = CoachingDto(
            breathing = BreathingDto("样例呼吸提示。".repeat(30)),
            manualStand = ManualStandDto("a65-01-sit-to-stand", "坐站起", 1, 8, 60, 2,
                CuesDto(how = "样例动作提示。".repeat(30)), listOf("样例")),
        ))
        val state = WorkoutSessionState(status = WorkoutPhaseStatus.PAUSED, course = course, standPending = true,
            seniorPolicy = SeniorPolicy(true, false), supervision = "family")
        rule.setContent {
            YangXiaTheme {
                Box(Modifier.size(320.dp, 300.dp)) { StandScreen(state) {} }
            }
        }
        rule.onNodeWithText("已完成呼吸练习，查看坐站起").performScrollTo().performClick()
        rule.onNodeWithText("坐站起 · 自己掌握节奏").assertIsDisplayed()
        rule.onNodeWithText("陪护人离开或有不适，立即停下。站着先扶稳，有稳固座位再坐下。若摔倒，不要急着起来。" +
            "遇到急症先呼救，不等吃糖后再看。意识不清或不能安全吞咽时，马上呼救，不喂食、不喂水。安全后再如实记录。").assertIsDisplayed()
        rule.onNodeWithTag("stand-emergency").assertIsDisplayed()
        rule.onNodeWithText("结束本次练习").assertIsDisplayed()
        rule.onNodeWithText("已坐稳，开始后续播放").assertIsNotDisplayed()
    }
}
