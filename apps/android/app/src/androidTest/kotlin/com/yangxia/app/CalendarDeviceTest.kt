package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.storage.*
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.DayPanel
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
                { _,_,_,_ -> error("不应自动回答") }, { c, answers -> opened = c to answers }, {}, freshDay = { current })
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
