package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.storage.*
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.DayPanel
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.ui.screens.CompletedPart
import com.yangxia.app.ui.screens.ChecksCard
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import java.time.LocalDate
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 只读合成的课程与问答，不接触手机登录、档案或系统权限。 */
@RunWith(AndroidJUnit4::class)
class CalendarDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val profile = CachedProfileEntity("fixture", "时间线", "a18", "样例", true, false, null, null, "now")
    private val fixture = dayFixture(profile.profileId, profile.age, "test")
    private val date = fixture.date
    private val formal = Assignment("a", date, "formal", "A", "today", start = "07:30", end = "08:15")
    private val later = formal.copy(id = "b", date = LocalDate.parse(date).plusDays(1).toString(), day = "B", batchId = "later")
    private val lunch = Assignment("noon", date, "recovery", relaxId = "lunch", start = "12:15", end = "12:30")
    private val plan = PlanCalendar(true, false, listOf(lunch, later, formal))
    private val sequence = StretchSequence("样例章节", emptyList(), listOf(StretchStep("手动项", "按原文完成后继续")))
    private val meal = Relax("lunch", "午餐后散步", "样例")
    private val spec = fixture.spec.copy(
        warmups = mapOf("A" to sequence), stretches = mapOf("A" to sequence), relax = listOf(meal),
        schedule = CalendarRules("样例", listOf("lunch"), listOf("lunch"), listOf(meal), guideVariants = listOf("")),
    )
    private val row = CachedCourseEntity("today-row", profile.profileId, "course", "正式课样例", 1, 1, "A", false, "hash",
        dayJson.encodeToString(DeliveryEnvelopeDto(course = CourseDto(id = "course", source = CourseSourceDto(product = "样例", day = "A")),
            checks = listOf(PreSessionCheckDto(kind = "readiness")))), null, "active", null, "t", batchId = "today")
    private var current by mutableStateOf(fixture.copy(spec = spec, state = fixture.state.copy(calendar = plan),
        cache = fixture.cache.copy(spec = dayJson.encodeToString(spec))))
    private val saved = mutableListOf<DayEvent>()
    private val stopAttempts = mutableListOf<DayEvent>()
    private val writes = DayWrites()
    private var visible by mutableStateOf(true)
    private var opened: Pair<CachedCourseEntity, DayAnswers>? = null

    private fun show(failFirstStop: Boolean = false) {
        rule.setContent {
            val fixture = fixtureActions(profile.profileId, profile.age)
            val a = DayActions(DayScreen(current), fixture.rules, { _, e -> saved += e },
                { _,_,_ -> error("不应自动回答") }, { c, answers -> opened = c to answers }, {}, freshDay = { current },
                writes = writes, append = { v, event, done ->
                    if (event.symptoms.any) stopAttempts += event
                    if (!event.symptoms.any || !failFirstStop || stopAttempts.size > 1) {
                        saved += event
                        if (event.symptoms.any) {
                            val state = if (event.date == v.date) v.state.copy(blocked = true,
                                decision = "今天不练", symptoms = event.symptoms) else v.state
                            current = v.copy(state = state.copy(pendingIds = listOf(event.id),
                                pendingDates = mapOf(event.id to event.date),
                                medicalIds = if (event.symptoms.chest) listOf(event.id) else emptyList()))
                        }
                        done()
                    }
                })
            if (visible) YangXiaTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    DayPanel(a,profile,listOf(row, row.copy(courseRecordId = "tomorrow", batchId = "later", day = "B")), "tomorrow", false)
                }
            }
        }
    }

    private fun click(tag: String) {
        rule.waitUntil(10_000) { rule.onAllNodes(hasTestTag(tag) and isEnabled()).fetchSemanticsNodes().size == 1 }
        val node = rule.onNodeWithTag(tag)
        if (tag != "stretch-next") node.performScrollTo()
        node.performClick()
    }

    private val pilot = plan.copy(pilot = true, canManage = true, hintDate = date,
        assignments = listOf(formal, lunch.copy(completed = true), later))
    private val moved = formal.copy(id = "moved", batchId = "new-batch",
        date = LocalDate.parse(date).plusDays(3).toString(), start = "19:20", end = "20:25")
    private val movedRow = row.copy(courseRecordId = "moved-row", batchId = "new-batch",
        envelopeJson = dayJson.encodeToString(DeliveryEnvelopeDto(
            course = CourseDto(id = "course", source = CourseSourceDto(product = "18-39岁-居家版", day = "A",
                plan = "yangxia.plans/1", phase = "起始", type = "标准")),
            checks = listOf(PreSessionCheckDto(kind = "readiness")))))
    private var readbacks = 0
    private var refreshError by mutableStateOf<String?>(null)

    /** 使用今天页自己的滚动容器。只模拟上层回读，不打开浏览器或访问服务器。 */
    private fun showToday(initial: PlanCalendar = pilot) {
        current = current.copy(state = current.state.copy(calendar = initial))
        rule.setContent {
            val rules = fixtureActions(profile.profileId, profile.age).rules
            val actions = DayActions(DayScreen(current), rules, { _, e -> saved += e },
                { _, _, _ -> error("回读不应代答") }, { _, _ -> error("回读不应开练") }, {},
                reload = { readbacks++ })
            YangXiaTheme {
                Box {
                    Box(Modifier.size(320.dp, 460.dp)) {
                        val rows = if (moved in current.state.calendar?.assignments.orEmpty()) listOf(movedRow) else listOf(row)
                        TodayScreen(listOf(profile), profile, false, rows, emptyList(), null,
                            false, refreshError, null, {}, {}, {}, {}, dayActions = actions)
                    }
                }
            }
        }
        rule.waitUntil(10_000) { rule.onAllNodesWithTag("personal-add").fetchSemanticsNodes().size == 1 }
    }

    private fun updateToday(calendar: PlanCalendar, day: String = date, owner: String = fixture.cache.owner) {
        rule.runOnIdle {
            refreshError = null
            current = current.copy(state = current.state.copy(date = day, calendar = calendar),
                cache = current.cache.copy(owner = owner, version = current.cache.version + 1))
        }
        rule.waitForIdle()
    }

    private fun scrollPastHeader() {
        rule.onNodeWithTag("today-disclaimer").performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("养夏 · 跟练").assertIsNotDisplayed()
    }

    @Test fun changedScheduleReturnsToTopAndHighlightsTheMovedLesson() {
        showToday()
        scrollPastHeader()
        updateToday(pilot.copy(pendingChange = true))
        rule.onNodeWithText("养夏 · 跟练").assertIsDisplayed()
        scrollPastHeader()
        val refreshed = pilot.copy(assignments = pilot.assignments - formal + moved)
        // 补传回执可能先带回新课表，但还不能当作完整回读或覆盖交接前的原时段。
        updateToday(refreshed.copy(pendingChange = true))
        rule.onNodeWithTag("calendar-readback-result").assertDoesNotExist()
        updateToday(refreshed)
        // 结果本身不调用 performScrollTo，避免测试替用户找到新时段。
        val result = rule.onNodeWithTag("calendar-readback-result")
        result.assertIsDisplayed().assertTextContains(moved.date, substring = true)
            .assertTextContains("19:20–20:25", substring = true).assertTextContains("腿臀训练", substring = true)
            .assertTextContains("主课 · 力量", substring = true)
        assertFalse(hasText(later.date, substring = true).matches(result.fetchSemanticsNode()))
        rule.onNodeWithTag("day-change-readback").assertDoesNotExist()
        rule.onNodeWithTag("skip-noon").assertDoesNotExist()
        click("calendar-preview")
        rule.onNodeWithText(later.date, substring = true).assertExists()
        click("calendar-preview")
        scrollPastHeader()
        updateToday(refreshed)
        rule.onNodeWithText("养夏 · 跟练").assertIsNotDisplayed()
        rule.onNodeWithText(later.date, substring = true).assertDoesNotExist()
        assertEquals(0, readbacks)
        assertTrue(saved.isEmpty())
    }

    @Test fun changingOnlyTodaysActivityHighlightsItsNewTimeAfterFullReadback() {
        val original = pilot.copy(assignments = listOf(formal, lunch, later))
        showToday(original)
        updateToday(original.copy(pendingChange = true))
        val revised = original.copy(assignments = listOf(
            formal.copy(id = "reissued", batchId = "new-batch"),
            lunch.copy(id = "new-noon", start = "12:45", end = "13:00"), later,
        ))
        updateToday(revised.copy(pendingChange = true))
        rule.onNodeWithTag("calendar-readback-result").assertDoesNotExist()
        updateToday(revised)
        rule.onNodeWithTag("calendar-readback-result").assertIsDisplayed()
            .assertTextEquals("已刷新安排\n今天  12:45–13:00 · 独立恢复 · 午餐后散步")
        assertTrue(saved.isEmpty())
    }

    @Test fun extraChangesPointToTodaysListAndOnlyUseThePreviewForLaterDates() {
        val walks = listOf(meal, Relax("walk", "晚餐后散步", "样例"))
        val ids = walks.map { it.id }
        val both = spec.copy(relax = walks, schedule = CalendarRules("样例", ids, ids, walks, guideVariants = listOf("")))
        current = current.copy(spec = both, cache = current.cache.copy(spec = dayJson.encodeToString(both)))
        val evening = lunch.copy(id = "evening", relaxId = "walk", start = "19:00", end = "19:30")
        val original = pilot.copy(assignments = listOf(evening, lunch, formal))
        val revised = original.copy(assignments = listOf(
            evening.copy(start = "19:45", end = "20:15"),
            lunch.copy(start = "12:45", end = "13:00"),
            formal.copy(start = "08:00", end = "08:45"),
        ))
        showToday(original)
        updateToday(original.copy(pendingChange = true))
        updateToday(revised)
        val result = rule.onNodeWithTag("calendar-readback-result")
        result.assertIsDisplayed().assertTextContains("今天  08:00–08:45", substring = true)
            .assertTextContains("今天  12:45–13:00", substring = true)
            .assertTextContains("今天还有 1 项变动，请在下方核对。", substring = true)
        assertFalse(hasText("查看后续安排", substring = true).matches(result.fetchSemanticsNode()))
        rule.onNodeWithTag("calendar-preview").assertDoesNotExist()
        rule.onNodeWithText("19:45–20:15 · 独立恢复 · 晚餐后散步").assertExists()
        updateToday(revised.copy(pendingChange = true))
        updateToday(original.copy(assignments = original.assignments + later))
        result.assertTextContains("今天还有 1 项变动", substring = true)
            .assertTextContains("后续还有 1 项变动，点“查看后续安排”核对。", substring = true)
        click("calendar-preview")
        rule.onNodeWithText(later.date, substring = true).assertExists()
        assertTrue(saved.isEmpty())
    }

    @Test fun failedManualRefreshStaysPendingThenUnchangedScheduleOnlyConfirmsReadback() {
        showToday()
        updateToday(pilot.copy(pendingChange = true))
        click("day-change-readback")
        rule.runOnIdle { refreshError = "刷新失败，请重试" }
        rule.onNodeWithTag("day-change-readback").assertIsEnabled()
        rule.onNodeWithTag("calendar-readback-result").assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        click("day-change-readback")
        // 同一时段仅重发编号，不应标作新增。
        updateToday(pilot.copy(assignments = pilot.assignments - later + later.copy(id = "reissued")))
        rule.onNodeWithTag("calendar-readback-result").assertIsDisplayed().assertTextEquals("已刷新安排")
        assertEquals(2, readbacks)
        assertTrue(saved.isEmpty())
    }

    @Test fun aDifferentGrantOrLocalDateCannotClaimTheOldReadback() {
        showToday()
        val waiting = pilot.copy(pendingChange = true)
        updateToday(waiting)
        val changed = pilot.copy(assignments = pilot.assignments - formal + moved)
        updateToday(changed, owner = "new-grant")
        rule.onNodeWithTag("calendar-readback-result").assertDoesNotExist()
        updateToday(waiting, owner = "new-grant")
        scrollPastHeader()
        // 本地先过午夜，缓存仍带有昨天的待回读标记和 hintDate。
        updateToday(waiting, later.date, "new-grant")
        rule.onNodeWithText("养夏 · 跟练").assertIsDisplayed()
        updateToday(changed.copy(hintDate = later.date), later.date, "new-grant")
        rule.onNodeWithTag("calendar-readback-result").assertDoesNotExist()
        assertEquals(0, readbacks)
    }

    @Test fun timelineAllowsManualWarmupAndIndependentRecoveryButNotFutureCourse() {
        show()
        click("calendar-preview")
        rule.onNodeWithText("正式课 · B 日", substring = true).assertExists()
        rule.answerSafety()
        click("calendar-recovery-done")
        click("calendar-recovery-save")
        rule.runOnIdle {
            assertEquals(lunch.id, saved.single().recoveryAssignmentId)
            assertNull(saved.single().courseRecordId)
            current = current.copy(state = current.state.copy(calendar = plan.withPending(saved)))
        }
        rule.onNodeWithTag("calendar-recovery-save").assertDoesNotExist()
        rule.onNodeWithTag("day-start").assertIsNotEnabled()
        rule.onNodeWithText("只热身不算正式训练。请另留时间做手动项目，做过的不用重复。").assertExists()
        click("warmup-open")
        click("stretch-next")
        click("warmup-confirm")
        rule.runOnIdle {
            assertEquals("warmup", saved.last().guide)
            assertNull(saved.last().courseRecordId)
            assertNull(opened)
        }
        click("day-start")
        val proof = rule.runOnIdle {
            val (course, answers) = checkNotNull(opened)
            assertEquals(row, course)
            val valid = checkNotNull(answers.warmup)
            assertTrue(valid())
            current = current.copy(state = current.state.copy(calendar = plan.copy(paused = true, pauseId = "pause")))
            valid
        }
        rule.onNodeWithTag("calendar-paused").assertExists()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        rule.runOnIdle { assertFalse(proof()) }
    }

    private fun expectGuideRetry() {
        rule.onNodeWithTag("guide-stop-retry").assertIsEnabled()
        rule.onNodeWithText("先别开练", substring = true).assertExists()
        for (tag in listOf("day-start", "day-safe", "warmup-open", "warmup-confirm", "stretch-open",
            "stretch-next", "guide-manual-complete", "calendar-recovery-save")) {
            rule.onNodeWithTag(tag).assertDoesNotExist()
        }
        assertNull(opened)
    }

    @Test fun warmupDialogStopRetainsItsNumberThroughRecreationAndOnlyRetriesForItsOwner() {
        show(failFirstStop = true)
        rule.answerSafety()
        click("warmup-open")
        rule.onNode(hasText("头晕") and hasAnyAncestor(isDialog())).performScrollTo().performClick()
        expectGuideRetry()
        val original = stopAttempts.single()
        assertTrue(original.pending == true && original.symptoms.dizzy)
        assertTrue(saved.isEmpty())
        rule.runOnIdle { visible = false }
        rule.onNodeWithTag("guide-stop-retry").assertDoesNotExist()
        rule.runOnIdle { visible = true }
        expectGuideRetry()
        updateToday(plan, owner = "different-grant")
        rule.onNodeWithTag("guide-stop-retry").assertDoesNotExist()
        rule.onNodeWithText("不适还没有存好", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        updateToday(plan)
        expectGuideRetry()
        rule.runOnIdle {
            val changed = spec.copy(week = 2)
            current = current.copy(spec = changed, cache = current.cache.copy(spec = dayJson.encodeToString(changed)))
        }
        expectGuideRetry()
        click("guide-stop-retry")
        rule.onNodeWithTag("guide-stop-retry").assertDoesNotExist()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        assertEquals(listOf(original, original), stopAttempts)
        assertEquals(listOf(original), saved)
    }

    @Test fun failedActivityStopInvalidatesWarmupAndCannotTurnIntoTodaysReportAfterMidnight() {
        show(failFirstStop = true)
        rule.answerSafety()
        click("warmup-confirm")
        rule.onNodeWithTag("day-start").assertIsEnabled()
        // 已确认热身后只剩独立活动的不适按钮。
        rule.onNodeWithText("疼痛").performScrollTo().performClick()
        expectGuideRetry()
        val original = stopAttempts.single()
        assertTrue(original.symptoms.pain)
        updateToday(plan, day = later.date)
        expectGuideRetry()
        rule.onNodeWithText("${original.date} 的不适还没有存好", substring = true).assertExists()
        assertEquals("warmup", saved.single().guide)
        click("guide-stop-retry")
        rule.onNodeWithTag("guide-stop-retry").assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        rule.onNodeWithText("只回想 ${original.date}", substring = true).assertExists()
        assertEquals(listOf(original, original), stopAttempts)
        assertEquals(original, saved.last())
        assertFalse(current.state.symptoms.any)
    }

    @Test fun failedPostPracticeStopCannotReopenStretchOrRecordCompletion() {
        val start = Start("one", row.courseRecordId, row.batchId, "", false, 1, 1)
        current = current.copy(state = current.state.copy(starts = listOf(start),
            completedStartIds = listOf(start.id), closedStartIds = listOf(start.id)))
        show(failFirstStop = true)
        rule.onNodeWithText("胸闷").performScrollTo().performClick()
        expectGuideRetry()
        val original = stopAttempts.single()
        assertTrue(original.symptoms.chest)
        rule.runOnIdle {
            current = current.copy(cache = current.cache.copy(timezone = "Pacific/Kiritimati"),
                state = blankDay().copy(date = later.date, calendar = plan))
        }
        expectGuideRetry()
        click("guide-stop-retry")
        rule.onNodeWithTag("stretch-open").assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        rule.onNodeWithText("安全后问医生", substring = true).performScrollTo().assertIsDisplayed()
            .assertTextContains("网页「排课中心 → 每周状态与其他运动」核对本次医生同意", substring = true)
            .assertTextContains("不能只换成半量课", substring = true)
        assertEquals(listOf(original, original), stopAttempts)
        assertEquals(listOf(original), saved)
    }

    @Test fun seniorStretchChecksStrictestVerifiedModeAndDoesNotReuseAnotherStart() {
        val context = rule.activity.applicationContext
        org.junit.Assume.assumeTrue(context.packageName != "com.yangxia.app")
        val store = WorkoutCheckpointStore(context)
        check(store.load() == null)
        val course = CourseDto(id = row.courseId, age = "a65", source = CourseSourceDto(product = "样例", day = "A"),
            coaching = CoachingDto(seniorGuide = SeniorGuideDto(soloAllowed = true)))
        val senior = row.copy(envelopeJson = dayJson.encodeToString(DeliveryEnvelopeDto(course = course,
            checks = listOf(PreSessionCheckDto(kind = "readiness")))))
        val settings = PlaybackSettingsDto()
        val compiled = PlayerPlanResultDto(course, settings, timeline = TimelineDto(totalDuration = 1.0), units = emptyList())
        fun switch(id: String, mode: String?) {
            if (mode != null) {
                val record = WorkoutSessionRecord(startEventId = id, profileId = profile.profileId, profileCode = profile.code,
                    originalOwner = fixture.cache.owner, courseRecordId = senior.courseRecordId, courseSnapshotHash = senior.snapshotHash,
                    course = course, courseJson = dayJson.encodeToString(course), plan = compiled, settings = settings,
                    startedAtIso = "2026-11-02T00:00:00Z", initialSupervision = "solo")
                store.saveSession(record, WorkoutProgressCheckpoint(startEventId = id, status = WorkoutProgressCheckpoint.STATUS_COMPLETED,
                    elapsedSec = 1.0, nextEventIdx = 1, lastEventIndex = 0, playedEventIndices = listOf(0),
                    supervision = mode, endedAtIso = "2026-11-02T00:00:01Z"))
                store.clear(id)
            }
            val start = Start(id, senior.courseRecordId, senior.batchId, "", false, 1, 1, "solo")
            current = current.copy(spec = spec.copy(age = "a65"), state = current.state.copy(
                starts = listOf(start), familyRequired = false, completedStartIds = listOf(id), closedStartIds = listOf(id)))
        }
        try {
            switch("verified", "solo")
            rule.setContent {
                val actions = fixtureActions(profile.profileId, "a65")
                YangXiaTheme {
                    Column(Modifier.verticalScroll(rememberScrollState())) { CompletedPart(current, listOf(senior), actions, false) }
                }
            }
            rule.waitUntil(5_000) { rule.onAllNodesWithTag("senior-solo").fetchSemanticsNodes().size == 1 }
            rule.onNodeWithText("出现不适先停。退出整理不会丢失已保存的记录。", substring = true).assertExists()
            click("senior-accompanied")
            rule.onNodeWithTag("stretch-open").assertDoesNotExist()
            click("senior-confirm")
            rule.onNodeWithTag("stretch-open").assertExists()
            assertEquals("family", store.completedSupervision(profile.profileId, fixture.cache.owner, "verified", senior.courseRecordId, senior.snapshotHash))
            for ((id, mode) in listOf("another" to null, "verified" to null, "stricter" to "family")) {
                rule.runOnIdle { switch(id, mode) }
                rule.waitUntil(5_000) { rule.onAllNodesWithTag("senior-accompanied").fetchSemanticsNodes().size == 1 }
                rule.onNodeWithTag("senior-other").assertDoesNotExist()
                rule.onNodeWithTag("senior-solo").assertDoesNotExist()
                rule.onNodeWithTag("stretch-open").assertDoesNotExist()
            }
        } finally { store.clear() }
    }

    @Test fun mismatchedConditionsGiveDirectionsOnlyWhenTheCourseProvidesNoSpecificStop() {
        val condition = PreSessionCheckDto(ask = "样例", recorded = true, conservative = false)
        var check by mutableStateOf(condition)
        rule.setContent {
            YangXiaTheme { ChecksCard(listOf(check), mapOf(0 to false)) { _,_ -> } }
        }
        rule.onNodeWithText("网页「家庭与档案」更新训练条件，再到「排课中心」重新发课", substring = true).assertExists()
        rule.runOnIdle { check = condition.copy(stop = "保留原课的专门提示") }
        rule.onNodeWithText("保留原课的专门提示").assertExists()
        rule.onNodeWithText("重新发课", substring = true).assertDoesNotExist()
    }

    @Test fun completedPartOffersStretchAndPausingStopsIt() {
        val start = Start("one",row.courseRecordId,row.batchId,"",false,1,1)
        current = current.copy(state = current.state.copy(starts = listOf(start), completedStartIds = listOf(start.id),
            closedStartIds = listOf(start.id)))
        show()
        click("stretch-open")
        click("stretch-next")
        rule.runOnIdle {
            assertEquals("stretch", saved.single().guide)
            assertEquals(row.courseRecordId,saved.single().guideCourseRecordId)
        }
        click("stretch-open")
        rule.runOnIdle {
            current = current.copy(state = current.state.copy(calendar = plan.copy(paused = true, pauseId = "pause")))
        }
        rule.onNodeWithTag("stretch-next").assertDoesNotExist()
        rule.onNodeWithTag("calendar-paused").assertExists()
    }
}
