package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import java.time.LocalDate
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 仅合成课表和 Compose 界面。不读登录信息，不开播放服务，不发课，不写入记录。 */
@RunWith(AndroidJUnit4::class)
class LessonNamesDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val profile = CachedProfileEntity("fixture", "样例", "a18", "18-39岁-居家版", true, false, null, null, "now")
    private val day = blankDay()
    private val source = CourseSourceDto(product = profile.product, day = "B", type = "标准", plan = "yangxia.plans/1", phase = "起始")
    private val legacy = CourseDto(id = "course", name = "18-39 居家 · 第 1 周 · B 日", source = source)
    private fun row(c: CourseDto, batch: String, env: DeliveryEnvelopeDto = DeliveryEnvelopeDto(course = c,
        checks = listOf(PreSessionCheckDto(kind = "readiness")))): CachedCourseEntity =
        CachedCourseEntity(batch, profile.profileId, c.id, c.name, 1, 1, c.source.day!!, c.source.half == true,
            "hash", dayJson.encodeToString(env), null, "active", null, "now", batchId = batch,
            variant = c.source.variant.orEmpty(), part = c.coaching?.part?.n ?: 1, parts = c.coaching?.part?.of ?: 1)

    @Test fun todayFutureChangeAndInvalidatedUseSourceIdentity() {
        val today = Assignment("today", day.date, "formal", "B", "batch", start = "07:00", end = "08:00")
        val later = today.copy(id = "later", day = "C", batchId = "next", date = LocalDate.parse(day.date).plusDays(2).toString())
        val state = day.copy(calendar = PlanCalendar(true, false, listOf(today, later), pilot = true, canManage = true))
        val rows = listOf(row(legacy,"batch"), row(legacy.copy(id = "future", source = source.copy(day = "C")), "next"),
            row(legacy.copy(id = "old", source = source.copy(day = "B+C", type = "减量")), "old").copy(status = "invalidated"))
        rule.setContent {
            YangXiaTheme {
                Box(Modifier.safeDrawingPadding().widthIn(max = 320.dp)) {
                    TodayScreen(listOf(profile), profile, true, rows, emptyList(), null, false, null, null,
                        {}, {}, {}, {}, dayActions = fixtureActions(profile.profileId, profile.age, state))
                }
            }
        }
        rule.onNodeWithTag("day-slot-today").assertTextContains("胸肩与核心", substring = true)
            .assertTextContains("主课 · 力量", substring = true)
        rule.onNodeWithTag("day-selected-slot").assertTextContains("胸肩与核心", substring = true)
        rule.onNodeWithText("上肢推拉合练 · 力量 · 减量周", substring = true).assertExists()
        rule.onNodeWithTag("calendar-preview").performScrollTo().performClick()
        rule.onNodeWithText("背部与手臂", substring = true).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("B 日", substring = true).assertDoesNotExist()
        rule.onNodeWithTag("day-move").performScrollTo().performClick()
        rule.onNodeWithText("调整 ${day.date} · 胸肩与核心", substring = true).assertIsDisplayed()
    }

    @Test fun restrictedOrMissingReadinessHidesInvalidatedDetailsOnBoundPhone() {
        val old = row(legacy, "old").copy(status = "invalidated", invalidatedReason = "原记录样例")
        var consent by mutableStateOf<ConsentStatusDto?>(null)
        var ready by mutableStateOf(true)
        rule.setContent {
            YangXiaTheme {
                TodayScreen(listOf(profile), profile, true, listOf(old), emptyList(), null, false, null, null,
                    {}, {}, {}, {}, consentRequired = consent,
                    dayActions = if (ready) fixtureActions(profile.profileId, profile.age, day) else null)
            }
        }
        fun hidden() {
            rule.onNodeWithText("胸肩与核心", substring = true).assertDoesNotExist()
            rule.onNodeWithText("原记录样例", substring = true).assertDoesNotExist()
        }
        rule.onNodeWithText("胸肩与核心", substring = true).assertExists()
        rule.runOnIdle { consent = ConsentStatusDto(profileId = profile.profileId, age = profile.age) }
        hidden()
        rule.runOnIdle { consent = consent?.copy(withdrawRequestedAt = "2026-12-01T00:00:00Z") }
        hidden()
        rule.runOnIdle { consent = null; ready = false }
        hidden()
        rule.runOnIdle { ready = true }
        rule.onNodeWithText("胸肩与核心", substring = true).assertExists()
    }

    @Test fun manualCardioAndMinimumAreBasedOnThisVersionOnly() {
        val d = legacy.copy(source = source.copy(day = "D"))
        val bike = buildJsonObject { put("name", "动感单车"); put("reason", "播放开始前 · 按本周安排核对"); put("at", 0) }
        var envelope by mutableStateOf(DeliveryEnvelopeDto(course = d, follow = listOf(bike)))
        rule.setContent {
            YangXiaTheme {
                Column(Modifier.safeDrawingPadding().widthIn(max = 320.dp).verticalScroll(rememberScrollState())) {
                    CourseHead(row(envelope.course, "test", envelope), envelope, 12)
                }
            }
        }
        rule.onNodeWithTag("today-lesson-title").assertTextEquals("全身循环")
        rule.onNodeWithTag("today-lesson-details").assertTextContains("综合")
        rule.onNodeWithText("先按本周安排另做单车有氧", substring = true).assertIsDisplayed()
        for (at in listOf(null, 1)) {
            val invalid = buildJsonObject {
                put("name", "动感单车")
                put("reason", "播放开始前 · 按本周安排核对")
                if (at != null) put("at", at)
            }
            rule.runOnIdle { envelope = envelope.copy(follow = listOf(invalid)) }
            rule.onNodeWithText(CHECK_FOLLOW).assertIsDisplayed()
            rule.onNodeWithText("先按本周安排另做", substring = true).assertDoesNotExist()
        }
        rule.runOnIdle { envelope = envelope.copy(follow = emptyList()) }
        rule.onNodeWithText(CHECK_FOLLOW).assertIsDisplayed()
        rule.onNodeWithText("单车", substring = true).assertDoesNotExist()
        rule.runOnIdle {
            val item = CourseItemDto(exercise = "squat", name = "徒手深蹲")
            envelope = envelope.copy(course = d.copy(source = d.source.copy(variant = "minimum-squat"),
                blocks = listOf(CourseBlockDto(items = listOf(item)))))
        }
        rule.onNodeWithTag("today-lesson-title").assertTextEquals("徒手深蹲")
        rule.onNodeWithTag("today-lesson-details").assertTextEquals("力量 · 最低可行")
        rule.onNodeWithText("全身循环", substring = true).assertDoesNotExist()
    }

    @Test fun pausedAndEndedPartKeepTheSameTitleAndControls() {
        val course = legacy.copy(coaching = CoachingDto(training = true, part = PartDto(2,3)))
        val session = WorkoutSessionState(course = course, status = WorkoutPhaseStatus.PAUSED)
        val label = "胸肩与核心 · 力量 · 培训期 · 第 2 部分，共 3 部分"
        var summary by mutableStateOf(false)
        rule.setContent {
            YangXiaTheme {
                Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                    if (summary) SummaryScreen("样例", course, emptyList(), false,
                        onSubmit = { _,_,_,_ -> error("不应保存") }, onDiscard = {})
                    else WorkoutScreen(session, emptyMap(), emptyMap(), {}, {}, {}, {})
                }
            }
        }
        rule.onNodeWithTag("workout-lesson").assertTextEquals(label).assertIsDisplayed()
        rule.onNodeWithTag("workout-pause").assertIsDisplayed()
        rule.onNodeWithTag("workout-end").assertIsDisplayed()
        rule.onNodeWithTag("workout-safety").assertIsDisplayed()
        rule.runOnIdle { summary = true }
        rule.onNodeWithText("样例 · $label").assertExists()
        rule.onNodeWithText("第 2／3 部分播放结束").assertExists()
        rule.onNodeWithText("B 日", substring = true).assertDoesNotExist()
    }
}
