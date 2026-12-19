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
import com.yangxia.app.ui.screens.CompletedPart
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
    private var opened: Pair<CachedCourseEntity, DayAnswers>? = null

    private fun show() {
        rule.setContent {
            val fixture = fixtureActions(profile.profileId, profile.age)
            val a = DayActions(DayScreen(current), fixture.rules, { _, e -> saved += e },
                { _,_,_ -> error("不应自动回答") }, { c, answers -> opened = c to answers }, {}, freshDay = { current })
            YangXiaTheme {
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
    private var readbacks = 0
    private var refreshError by mutableStateOf<String?>(null)

    /** 使用今天页自己的滚动容器。只模拟上层回读，不打开浏览器或访问服务器。 */
    private fun showToday() {
        current = current.copy(state = current.state.copy(calendar = pilot))
        rule.setContent {
            val rules = fixtureActions(profile.profileId, profile.age).rules
            val actions = DayActions(DayScreen(current), rules, { _, e -> saved += e },
                { _, _, _ -> error("回读不应代答") }, { _, _ -> error("回读不应开练") }, {},
                reload = { readbacks++ })
            YangXiaTheme {
                Box {
                    Box(Modifier.size(320.dp, 460.dp)) {
                        TodayScreen(listOf(profile), profile, false, listOf(row), emptyList(), null,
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

    @Test fun changedScheduleReturnsToTopAndOnlyHighlightsNewFutureTimes() {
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
            .assertTextContains("19:20–20:25", substring = true).assertTextContains("A", substring = true)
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
