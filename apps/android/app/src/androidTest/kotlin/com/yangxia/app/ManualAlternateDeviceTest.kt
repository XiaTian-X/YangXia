package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.ui.screens.ManualAlternatePreview
import com.yangxia.app.ui.screens.SummaryScreen
import com.yangxia.app.ui.screens.WorkoutScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ManualAlternateDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    @Test fun previewShowsThisLevelsMethodBeforePlayback() {
        val card = ManualAlternateDto("shoulder-tap", 0, "平板肩点·标准", 2, 2, 10, 60,
            CuesDto(how = "本级做法", points = "要点", errors = "常见错误", force = "发力", breath = "本级呼吸"),
            listOf("测试原文"))
        rule.setContent {
            YangXiaTheme { Column { ManualAlternatePreview(CourseDto(id = "sample", coaching = CoachingDto(manualAlternate = card))) } }
        }
        rule.onNodeWithText("本级做法").assertExists()
        rule.onNodeWithText("本级呼吸").assertExists()
        rule.onNodeWithText("第 2 级", substring = true).assertExists()
        rule.onNodeWithTag("manual-set").assertDoesNotExist()
    }

    @Test fun shoulderTapCountsOnlyByHandAndOnlyInThisWorkout() {
        val card = ManualAlternateDto("shoulder-tap", 0, "平板肩点·跪姿", 1, 2, 10, 60,
            CuesDto(how = "测试做法", points = "测试要点", errors = "测试纠正", force = "测试发力", breath = "碰到停一下，把气呼完"),
            listOf("测试原文"))
        val course = CourseDto(id = "sample", coaching = CoachingDto(manualAlternate = card))
        val state = mutableStateOf(WorkoutSessionState(status = WorkoutPhaseStatus.PAUSED, course = course, startEventId = "first"))
        rule.setContent {
            YangXiaTheme { WorkoutScreen(state.value, emptyMap(), emptyMap(), { error("关卡不应继续播放") }, {}, {}, {}) }
        }
        rule.onNodeWithTag("manual-card").performClick()
        rule.onNodeWithText("碰到停一下，把气呼完").assertExists()
        rule.onNodeWithText("本次已做 0 / 2 组").assertExists()
        rule.onNodeWithTag("manual-set").performScrollTo().performClick()
        rule.onNodeWithText("关闭，保持暂停").performClick()
        rule.onNodeWithTag("manual-card").performClick()
        rule.onNodeWithText("本次已做 1 / 2 组").assertExists()
        rule.onNodeWithTag("manual-set").performScrollTo().performClick().assertIsNotEnabled()
        rule.onNodeWithText("撤销上一组").performScrollTo().performClick()
        rule.onNodeWithText("本次已做 1 / 2 组").assertExists()
        rule.runOnIdle { state.value = state.value.copy(startEventId = "second") }
        rule.onNodeWithTag("manual-set").assertDoesNotExist()
        rule.onNodeWithTag("manual-card").performClick()
        rule.onNodeWithText("本次已做 0 / 2 组").assertExists()
    }

    @Test fun finalCardKeepsThePausedCountUntilSummaryIsClosedOrRestricted() {
        val card = ManualAlternateDto("shoulder-tap", 0, "平板肩点·跪姿", 1, 2, 10, 60,
            CuesDto(how = "做法", points = "要点", errors = "纠正", force = "发力", breath = "呼吸"), listOf("原文"))
        val course = CourseDto(id = "sample", coaching = CoachingDto(manualAlternate = card))
        val state = WorkoutSessionState(status = WorkoutPhaseStatus.PAUSED, course = course, startEventId = "first")
        val summary = mutableStateOf(false)
        val allowed = mutableStateOf(true)
        val count = mutableIntStateOf(0)
        rule.setContent {
            YangXiaTheme {
                if (summary.value) SummaryScreen("样例",course,emptyList(),false,
                    onSubmit = { _,_,_,_ -> error("手动卡不能提交记录") }, onDiscard = {},
                    manualSets = count.takeIf { allowed.value })
                else WorkoutScreen(state,emptyMap(),emptyMap(),{},{},{},{},manualSets = count)
            }
        }
        rule.onNodeWithTag("manual-card").performClick()
        rule.onNodeWithTag("manual-set").performScrollTo().performClick()
        rule.onNodeWithText("关闭，保持暂停").performClick()
        rule.runOnIdle { summary.value = true }
        rule.onNodeWithTag("summary-manual-card").performScrollTo().performClick()
        rule.onNodeWithText("本次已做 1 / 2 组").assertExists()
        rule.onNodeWithTag("manual-set").performScrollTo().performClick().assertIsNotEnabled()
        rule.runOnIdle { allowed.value = false }
        rule.onNodeWithTag("manual-set").assertDoesNotExist()
        rule.onNodeWithTag("summary-manual-card").assertDoesNotExist()
    }
}
