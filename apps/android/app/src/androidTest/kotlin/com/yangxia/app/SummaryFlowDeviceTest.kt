package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.CompositionLocalProvider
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
        fullyVisible("summary-note")
        val note = rule.onNodeWithTag("summary-note").fetchSemanticsNode()
        val bottom = rule.onNodeWithTag("summary-bottom").fetchSemanticsNode()
        assertTrue("备注被操作栏挡住", note.positionInRoot.y + note.size.height <= bottom.positionInRoot.y + 1f)
        fullyVisible("summary-continue")
        for (label in listOf("保存，接着练第 2 部分", "约 21 分钟 · 先做呼吸练习")) {
            val node = rule.onNodeWithText(label, useUnmergedTree = true).assertIsDisplayed().fetchSemanticsNode()
            val out = mutableListOf<TextLayoutResult>()
            node.config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(out)
            out.single().assertFullText()
        }
        fullyVisible("summary-later")
        rule.onNodeWithTag("summary-later").performClick()
        rule.runOnIdle { assertTrue(saved) }
    }

    @Test fun activityRecreationKeepsOnlyThisSessionsAnswersAndDoesNotReopenContinuation() {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        try { assumeTrue(repo.isEmptyFixture()) } finally { repo.quickJsProvider.close() }
        val bus = WorkoutPlaybackBus
        assumeTrue(bus.state.value.status == WorkoutPhaseStatus.IDLE)
        val state = WorkoutSessionState(
            profileId = "fixture", originalOwner = "fixture-owner", courseRecordId = "record", startEventId = "start",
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
            scenario.onActivity { activity ->
                vm = ViewModelProvider(activity)[AppViewModel::class.java]
                activity.setContent { Box(Modifier.size(1.dp)) {} }
            }
            rule.waitUntil(10_000) { vm.screen.value != AppScreen.CHECKING && !vm.busy.value }
            rule.runOnIdle {
                // 只模拟进入跟练，不播放、不联网。完成事件之后走真实的总结准备流程。
                val field = AppViewModel::class.java.getDeclaredField("_screen").apply { isAccessible = true }
                @Suppress("UNCHECKED_CAST")
                (field.get(vm) as MutableStateFlow<AppScreen>).value = AppScreen.WORKOUT
                bus.update { state }
            }
            rule.waitUntil(10_000) { vm.screen.value == AppScreen.SUMMARY }
            show()
            rule.onNodeWithText("吃力").performScrollTo().performClick()
            rule.onNodeWithText(ITEM_FEELS.first()).performScrollTo().performClick()
            rule.onNodeWithTag("summary-note").performScrollTo().performTextReplacement("样例备注")
            rule.onNodeWithText("头晕").performScrollTo().performClick()
            scenario.recreate()
            show()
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
        }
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
        rule.onNodeWithText("知道了，返回").performClick()
        withTimeout(5_000) { pending.join() }
        assertTrue(draft.submitting)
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
        rule.onNodeWithText("陪护人离开时先停下来。有不适立即结束并如实记录。").assertIsDisplayed()
        rule.onNodeWithText("已坐稳，开始后续播放").assertIsNotDisplayed()
    }
}
