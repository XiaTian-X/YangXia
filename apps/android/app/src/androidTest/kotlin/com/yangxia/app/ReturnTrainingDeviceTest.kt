package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.PendingSessionEntity
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.LocalDate

@RunWith(AndroidJUnit4::class)
class ReturnTrainingDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private val profile = CachedProfileEntity("fixture", "测恢复", "a18", "18-39岁-居家版", true, false, null, null, "now")

    private fun readOnly(view: DayView, rules: DayRules, offline: Boolean = false, week: ReviewWeek? = null) =
        DayActions(DayScreen(view), rules, { _, _ -> error("不应写入") }, { _, _, _ -> error("不应代答") },
            { _, _ -> error("不应开练") }, {}, offline = offline, reviewWeek = week)

    @Test fun pendingPracticeAndReturnDirectionsStaySeparateFromPickingUpALesson() {
        val today = blankDay()
        val date = LocalDate.parse(today.date)
        val week = ReviewWeek("return", today.date, date.minusDays(35).toString(), 1, 1)
        val plan = PlanCalendar(true, false, emptyList(), pilot = true, canManage = true, hintDate = today.date,
            weekStart = week.start, weekEnd = date.minusDays(29).toString())
        val view = dayFixture(profile.profileId, profile.age, "fixture", today.copy(calendar = plan, recheckOn = today.date))
        val pending = PendingSessionEntity("sample", profile.profileId, null, "lesson", null,
            "${week.start}T01:00:00Z", "{}", null, null, 0, 0, owner = view.cache.owner)
        var offline by mutableStateOf(false)
        var syncs = 0
        rule.setContent {
            val rules = fixtureActions(profile.profileId, profile.age).rules
            YangXiaTheme {
                TodayScreen(listOf(profile), profile, false, emptyList(), listOf(pending), null, false, null, null,
                    {}, { error("同步不应改为刷新") }, { syncs++ }, {}, dayActions = readOnly(view, rules, offline, week))
            }
        }
        rule.onNodeWithText("立即同步").performScrollTo().performClick()
        assertEquals(1, syncs)
        rule.onNodeWithTag("calendar-empty").assertTextContains("核对恢复训练", substring = true)
        rule.onNodeWithTag("week-directions").performScrollTo().performClick()
        rule.onNodeWithText(week.period).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("排课 → 恢复训练", substring = true).assertTextContains("另行发布", substring = true)
        rule.onNodeWithText("下一周怎么走", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("today-course-received").assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.runOnIdle { offline = true }
        rule.onNodeWithTag("week-directions").assertDoesNotExist()
        rule.onNodeWithText("立即同步").assertExists()
    }

    @Test fun splitLessonNamesMissingPartAndNeverCountsAnotherBatchOrTomorrow() {
        val today = blankDay()
        val slot = Assignment("main", today.date, "formal", "A", "batch", start = "16:00", end = "17:00")
        val plan = PlanCalendar(true, false, listOf(slot), pilot = true, canManage = true,
            templateHash = "current", expectedRows = listOf("p1", "p2"), hintDate = today.date)
        fun part(n: Int): CachedCourseEntity {
            val key = "p$n"
            val course = CourseDto(id = key, source = CourseSourceDto(product = profile.product, day = "A",
                plan = "yangxia.plans/1", phase = "起始", segment = 1, week = 3),
                coaching = CoachingDto(training = true, part = PartDto(n, 2)))
            val env = DeliveryEnvelopeDto(course = course, templateHash = plan.templateHash,
                checks = listOf(PreSessionCheckDto(kind = "readiness")))
            return CachedCourseEntity(key, profile.profileId, key, "合成样例", 1, 3, "A", false, key,
                dayJson.encodeToString(env), null, "active", null, "", batchId = "batch", part = n, parts = 2)
        }
        val first = part(1)
        val second = part(2)
        var rows by mutableStateOf(listOf(first, second.copy(status = "invalidated")))
        var calendar by mutableStateOf(plan)
        var offline by mutableStateOf(true)
        rule.setContent {
            val rules = fixtureActions(profile.profileId, profile.age).rules
            val view = remember(calendar) { dayFixture(profile.profileId, profile.age, "fixture", today.copy(calendar = calendar)) }
            YangXiaTheme {
                TodayScreen(listOf(profile), profile, false, rows, emptyList(), null, false, null, null,
                    {}, {}, {}, {}, dayActions = readOnly(view, rules, offline))
            }
        }
        rule.onNodeWithTag("today-course-missing").assertTextContains("还缺第 2 部分", substring = true)
            .assertTextContains(today.date, substring = true)
        rule.onNodeWithTag("today-course-received").assertDoesNotExist()
        rule.onNodeWithText("作废了的课", substring = true).assertExists()
        rule.runOnIdle { rows = listOf(first.copy(batchId = "stale"), second); offline = false }
        rule.onNodeWithTag("today-course-received").assertDoesNotExist()
        rule.runOnIdle { rows = listOf(first, second) }
        rule.onNodeWithTag("today-course-missing").assertDoesNotExist()
        rule.onNodeWithTag("today-course-received").assertTextContains("已取齐 2 部分", substring = true)
        rule.onNodeWithTag("day-slot-main").assertTextContains("保留培训期提示", substring = true)
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        rule.runOnIdle { offline = true }
        rule.onNodeWithTag("today-course-received").assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertIsEnabled()
        val tomorrow = LocalDate.parse(today.date).plusDays(1).toString()
        rule.runOnIdle { offline = false; calendar = plan.copy(assignments = listOf(slot.copy(date = tomorrow))) }
        rule.onNodeWithTag("today-course-received").assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.onNodeWithTag("calendar-preview").performScrollTo().performClick()
        rule.onNodeWithText(tomorrow, substring = true).assertTextContains("腿臀训练", substring = true)
    }

    /** 仅在显式指定 returnPort 的空隔离包中联调。回环服务须已在合成自管档案上办理接续并只发布今天的半量课。 */
    @Test fun liveHalfLessonAfterReturn() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val port = InstrumentationRegistry.getArguments().getString("returnPort")
        assumeTrue("需要指定合成服务端口 returnPort", port != null)
        check(app.packageName != "com.yangxia.app" && checkNotNull(port).toInt() in 1..65535)
        val url = "http://127.0.0.1:$port"
        val repo = YangXiaRepository(app)
        var ownsData = false
        try {
            check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered)
            ownsData = true
            approveFixtureServer(url)
            val login = repo.loginWithPassword(url, "admin", "YangXia2026!")
            check(login.sessionKind == "mobile_account")
            val sample = repo.db.profileDao().listAll().single { it.code == profile.code }
            val id = sample.profileId
            check(sample.product == profile.product && sample.age == profile.age && !sample.hasConflict)
            check(repo.selectProfile(id, login))
            if (repo.consents.value[id] == null) repo.refreshTodayForProfile(id)
            val consent = checkNotNull(repo.consents.value[id])
            val first = checkNotNull(consent.firstLook)
            check(consent.required == null && !first.record && first.age == "a18" && first.step.kind == "风险告知")
            assertEquals(YangXiaRepository.StartBlock.READ_FIRST, repo.startBlock(id))
            var reading by mutableStateOf(true)
            var actions by mutableStateOf<DayActions?>(null)
            var rows by mutableStateOf(emptyList<CachedCourseEntity>())
            var current by mutableStateOf(sample)
            var reload: Deferred<DayView>? = null
            val refresh = {
                check(reload == null)
                reload = async {
                    repo.refreshAllProfilesAndToday()
                    repo.requireDay(id)
                }
            }
            rule.setContent {
                YangXiaTheme {
                    TodayScreen(listOf(current), current, false, rows, emptyList(), null, false, null, null,
                        {}, refresh, {}, {}, dayActions = actions, firstLook = first.takeIf { reading })
                }
            }
            rule.onNodeWithTag("first-look").assertTextContains("阅读本版安全须知")
            rule.onNodeWithTag("today-course-received").assertDoesNotExist()
            rule.onNodeWithTag("day-safe").assertDoesNotExist()
            // 独立成人的本机首阅。只模拟合成用户已读，不创建或发送任何确认。
            repo.markSeen(id, first.step.version, login)
            rule.runOnIdle { reading = false }
            rule.onNodeWithText("刷新").performScrollTo().performClick()
            val view = rule.runOnIdle { checkNotNull(reload) }.await()
            assertNull(repo.startBlock(id))
            val updated = checkNotNull(repo.db.profileDao().getById(id))
            val courses = repo.db.courseDao().listByProfile(id)
            val plan = checkNotNull(view.state.calendar)
            val slot = view.state.appointments.single()
            val original = courses.single { it.status == "active" }
            val env = checkEnvelope(original, courses, view.spec)
            assertEquals(1, updated.trainingWeek)
            assertEquals(2, updated.trainingAttempt)
            assertEquals(view.date, plan.weekStart)
            assertEquals(view.date, slot.date)
            assertEquals("A", slot.day)
            assertTrue(plan.managed && plan.pilot && plan.assignments.size == 1)
            assertEquals(slot.batchId, original.batchId)
            assertTrue(slot.half && original.half && env.course.source.half == true && env.course.coaching?.training == true)
            assertTrue(view.state.halfReminder && !slot.completed && view.state.starts.isEmpty())
            rule.runOnIdle { current = updated; rows = courses; actions = readOnly(view, repo.dayRules) }
            rule.onNodeWithText("今天 · ${view.date}").assertExists()
            rule.onNodeWithTag("day-slot-${slot.id}").assertTextContains("腿臀训练", substring = true)
                .assertTextContains("半量", substring = true)
            rule.onNodeWithTag("today-course-received").performScrollTo().assertIsDisplayed()
                .assertTextContains("开练前还要核对今天状态", substring = true)
            rule.onNodeWithText("中断后首次恢复正式训练", substring = true).assertExists()
            rule.onNodeWithTag("day-safe").performScrollTo().assertIsEnabled()
            rule.onNodeWithTag("day-start").assertDoesNotExist()
            rule.onNodeWithTag("calendar-preview").assertDoesNotExist()
            assertTrue(repo.requireDay(id).state.starts.isEmpty())
            assertTrue(repo.db.dayDao().list(view.cache.owner).isEmpty() && repo.db.pendingSessionDao().listAll().isEmpty())
            assertTrue(repo.logout())
        } finally {
            try {
                if (ownsData) repo.clearFixture()
            } finally {
                repo.quickJsProvider.close()
            }
        }
    }
}
