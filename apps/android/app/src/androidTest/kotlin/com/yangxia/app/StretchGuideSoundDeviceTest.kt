package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.*
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.StretchGuide
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 直接验证两种原引导，使用内存中的当天状态和测试包原件。无需麦克风、网络或更改系统音量。 */
@RunWith(AndroidJUnit4::class)
class StretchGuideSoundDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val product = "18-39岁-居家版"
    private val blocked = mutableStateOf(false)
    private fun launch(key: String) {
        val raw = InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json")
            .bufferedReader().use { dayJson.parseToJsonElement(it.readText()) }
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue(product)
        val spec = dayJson.decodeFromJsonElement(Readiness.serializer(), raw).copy(version = 1, week = 2)
        val rest = key == "rest"
        val day = blankDay().copy(date = "2026-11-04")
        val slot = Assignment("evening", day.date, "recovery", relaxId = "stretch", start = "20:00", end = "20:20")
        val calendar = PlanCalendar(true, false, listOf(slot), pilot = true, templateHash = "sample",
            weekStart = "2026-11-02", weekEnd = "2026-11-08")
        val base = dayFixture("sample", "a18", "synthetic", if (rest) day.copy(calendar = calendar) else day)
        val view = base.copy(cache = base.cache.copy(spec = dayJson.encodeToString(spec)), spec = spec)
        rule.setContent {
            val rules = fixtureActions(view.profileId, spec.age, view.state).rules
            val actions = DayActions(DayScreen(view), rules, { _,_ -> error("不应写入") }, { _,_,_ -> }, { _,_ -> }, {},
                offline = true, speechDevice = DevicePrefs(voiceVol = 100, cueVol = 0, breathVol = 0),
                freshDay = { if (blocked.value) null else view })
            YangXiaTheme {
                StretchGuide(view, spec.stretches.getValue(key), "查看本次", actions, product = product,
                    relaxId = if (rest) "stretch" else null, assignmentId = if (rest) slot.id else null,
                    guideKey = key) { error("离开引导不能确认完成") }
            }
        }
        open()
        val guide = spec.stretches.getValue(key)
        val step = guide.steps.first()
        val instruction = rule.onNodeWithText(step.text).assertIsDisplayed()
        val breathing = rule.onNodeWithText(step.breathing).assertIsDisplayed()
        val report = rule.onNodeWithText("疼痛")
        val notes = rule.onNodeWithTag("stretch-notes-title").assertTextContains("本次拉伸注意事项")
        rule.onNodeWithTag("stretch-rise-note").assertIsDisplayed()
        assertTrue(instruction.getUnclippedBoundsInRoot().bottom <= breathing.getUnclippedBoundsInRoot().top)
        assertTrue(breathing.getUnclippedBoundsInRoot().bottom <= report.getUnclippedBoundsInRoot().top)
        assertTrue(report.getUnclippedBoundsInRoot().bottom <= notes.getUnclippedBoundsInRoot().top)
        for (line in guide.notes) {
            val original = rule.onNodeWithText(originalGuide(product, line)).assertExists()
            assertTrue(notes.getUnclippedBoundsInRoot().bottom <= original.getUnclippedBoundsInRoot().top)
        }
    }

    private fun open() {
        rule.onNodeWithTag("stretch-open").performClick()
        rule.waitUntil(5000) {
            rule.onAllNodes(hasTestTag("stretch-timer") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
        }
    }

    @Test fun mutedOriginalRemainsManualWhenPausedExitedAndReopened() {
        launch("rest")
        rule.onNodeWithTag("stretch-chapter").assertTextContains("下肢灵活性", substring = true)
        rule.onNodeWithTag("stretch-silent").assertTextContains("看屏幕", substring = true)
        rule.onNodeWithTag("stretch-chapter").assertTextContains("每侧 30 秒", substring = true)
        rule.onNodeWithTag("stretch-show-figure").assertIsDisplayed().performClick()
        rule.waitUntil(5000) { rule.onNodeWithTag("recovery-figure-canvas").isDisplayed() }
        rule.onNodeWithTag("recovery-figure-canvas").assertIsDisplayed()
        rule.onNodeWithTag("recovery-figure-play").assertTextEquals("看示范")
        rule.onNodeWithTag("recovery-figure-play").assertExists()
        rule.onNodeWithTag("recovery-voice").assertDoesNotExist()
        rule.onNodeWithTag("recovery-manual").assertDoesNotExist()
        rule.onNodeWithTag("stretch-notes-title").performScrollTo()
        rule.onNodeWithTag("stretch-timer").performClick()
        rule.onNodeWithText("暂停").assertExists()
        rule.onNodeWithTag("recovery-figure-canvas").assertDoesNotExist()
        rule.onNodeWithText("站立扶墙，手抓同侧脚踝", substring = true).assertIsDisplayed()
        rule.onNodeWithText("呼气，把脚跟拉向臀部", substring = true).assertIsDisplayed()
        rule.waitUntil(5000) {
            rule.onAllNodes(hasTestTag("stretch-chapter") and hasText("秒", substring = true))
                .fetchSemanticsNodes().isNotEmpty() && rule.onAllNodesWithText("30").fetchSemanticsNodes().isEmpty()
        }
        rule.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
        rule.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        rule.waitUntil(5000) { rule.onAllNodesWithText("继续").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag("stretch-next").assertDoesNotExist()
        rule.onNodeWithTag("stretch-exit").assertTextContains("退出引导").performClick()
        rule.onNodeWithTag("stretch-timer").assertDoesNotExist()
        open()
        rule.onNodeWithTag("stretch-return-note").assertTextContains("不用重做", substring = true)
            .assertTextContains("按章节查看", substring = true)
        rule.onNodeWithText("就位后开始").assertExists()
        rule.onNodeWithText("暂停").assertDoesNotExist()
    }

    @Test fun postPracticeShowsActualSequenceAndStopsWhenDayIsNoLongerKnown() {
        launch("A")
        rule.onNodeWithTag("stretch-chapter").assertTextContains("腿臀拉伸", substring = true)
        rule.onNodeWithTag("stretch-silent").assertExists()
        rule.onNodeWithText("本次按每侧 20 秒计时。").assertExists()
        rule.onNodeWithText("20").assertExists()
        rule.onNodeWithTag("stretch-timer").performClick()
        rule.runOnIdle { blocked.value = true }
        rule.waitUntil(5000) { rule.onAllNodesWithText("已停止").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag("stretch-timer").assertDoesNotExist()
        rule.onNodeWithTag("stretch-next").assertDoesNotExist()
        rule.onNodeWithTag("stretch-exit").performClick()
        rule.onNodeWithTag("stretch-chapter").assertDoesNotExist()
    }
}
