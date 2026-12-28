package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.*
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.screens.DayActions
import com.yangxia.app.ui.screens.DayPanel
import com.yangxia.app.ui.screens.DayWrites
import com.yangxia.app.ui.screens.StretchReading
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 只给阅读入口传合成的当天快照，不启动引导、服务或网络。 */
@RunWith(AndroidJUnit4::class)
class StretchReadingDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()

    private val product = "18-39岁-居家版"
    private fun sample(): DayView {
        val raw = InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json")
            .bufferedReader().use { dayJson.parseToJsonElement(it.readText()) }
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue(product)
        val source = JsonObject(raw.jsonObject + mapOf("version" to JsonPrimitive(1), "week" to JsonPrimitive(2)))
        val spec = dayJson.decodeFromJsonElement(Readiness.serializer(), source)
        val date = "2026-11-04"
        val noon = Assignment("noon", date, "recovery", relaxId = "lunch", start = "12:40", end = "12:55")
        val calendar = PlanCalendar(true, false, listOf(noon), pilot = true, templateHash = "sample",
            weekStart = "2026-11-02", weekEnd = "2026-11-08", stretchReadingOn = date)
        val state = blankDay().copy(date = date, calendar = calendar)
        val base = dayFixture("sample", "a18", "reader", state)
        return base.copy(cache = base.cache.copy(spec = source.toString()), spec = spec)
    }

    private fun reading(tag: String) = rule.onNodeWithTag("stretch-reading-$tag")
    private fun open() = reading("open").performClick()

    @Test fun todayCanReadBeforeAnsweringWithoutStartingOrRecordingLunch() {
        val v = sample()
        val p = CachedProfileEntity(v.profileId, "样例", v.spec.age, product, true, false, null, null, "t")
        val writes = DayWrites()
        val calls = mutableListOf<String>()
        rule.setContent {
            val rules = fixtureActions(v.profileId, v.spec.age, v.state).rules
            val actions = DayActions(
                screen = DayScreen(v), rules = rules, writes = writes,
                save = { _, _ -> calls += "save" }, hit = { _, _, _ -> calls += "hit" },
                open = { _, _ -> calls += "open" }, sync = { calls += "sync" },
                activity = { before, _, action -> calls += action; before },
                preview = { calls += "preview" },
            )
            YangXiaTheme {
                Column(Modifier.widthIn(max = 320.dp).verticalScroll(rememberScrollState())) {
                    DayPanel(actions, p, emptyList(), null, false)
                }
            }
        }
        fun stillWaiting() {
            rule.onNodeWithTag("day-slot-noon").assertIsEnabled()
            rule.onNodeWithTag("day-selected-slot").assertTextContains("午餐后散步", substring = true)
            rule.onNodeWithTag("day-safe").assertIsEnabled()
            rule.onNodeWithTag("day-result").assertDoesNotExist()
            rule.onNodeWithTag("calendar-recovery-done").assertDoesNotExist()
            rule.onNodeWithTag("relax-time").assertDoesNotExist()
        }
        stillWaiting()
        reading("open").performScrollTo().performClick()
        rule.onNodeWithText("加一行解释").performScrollTo().performClick()
        reading("show-side").performScrollTo().performClick()
        reading("answer-side").assertTextContains("左臀", substring = true)
        reading("close").performClick()
        stillWaiting()
        rule.runOnIdle {
            assertTrue(calls.toString(), calls.isEmpty())
            assertTrue(writes.selections.isEmpty() && writes.localStarts.isEmpty() && writes.failedCompletions.isEmpty())
        }
    }

    @Test fun originalAndExplanationKeepTheSameTextAndDoNotCarryAnswersAcrossCards() {
        val v = sample()
        rule.setContent {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.3f)) {
                YangXiaTheme { StretchReading(v, product, true) }
            }
        }
        open()
        val steps = v.spec.stretches.getValue("rest").steps
        val glute = steps.single { it.name == "臀肌 · 仰卧 4 字" }
        reading("original").assertTextEquals(glute.text)
        rule.onNodeWithText(glute.breathing).assertExists()
        rule.onNodeWithText(glute.sideLabel!!).assertExists()
        rule.onNodeWithText("不跟做", substring = true).assertExists()
        rule.onNodeWithText("120", substring = true).assertExists()
        reading("show-side").performScrollTo().performClick()
        reading("answer-side").assertTextContains("左臀", substring = true)
        rule.onNodeWithText("加一行解释").performScrollTo().performClick()
        reading("answer-side").assertDoesNotExist()
        reading("original").assertTextEquals(glute.text)
        rule.onNodeWithText("拉的是右臀", substring = true).assertExists()
        reading("show-partial").performScrollTo().performClick()
        reading("answer-partial").assertTextContains("整套拉伸未完成", substring = true)
        for ((name, answer) in listOf("股四头肌" to "左大腿前侧", "腘绳肌" to "右大腿后侧",
            "髋屈肌 · 跪姿弓步" to "左大腿根前侧", "小腿 · 弓步压墙" to "右小腿肚")) {
            reading(name).performScrollTo().performClick()
            reading("answer-partial").assertDoesNotExist()
            reading("answer-side").assertDoesNotExist()
            reading("original").assertTextEquals(steps.single { it.name == name }.text)
            reading("show-side").performScrollTo().performClick()
            reading("answer-side").assertTextContains(answer, substring = true)
        }
        rule.onNodeWithText("跪着膝盖还是疼", substring = true).performScrollTo().assertExists()
        rule.onNodeWithTag("stretch-open").assertDoesNotExist()
        rule.onNodeWithTag("calendar-recovery-done").assertDoesNotExist()
        reading("close").performClick()
        open()
        reading("answer-side").assertDoesNotExist()
        reading("original").assertTextEquals(glute.text)
    }

    @Test fun noStaleReaderAfterSwitchOrWithdrawalOfEligibility() {
        val original = sample()
        val current = mutableStateOf(original)
        val eligible = mutableStateOf(true)
        rule.setContent { YangXiaTheme { StretchReading(current.value, product, eligible.value) } }
        open()
        reading("show-side").performScrollTo().performClick()
        rule.runOnIdle { current.value = original.copy(cache = original.cache.copy(owner = "other")) }
        reading("answer-side").assertDoesNotExist()
        reading("close").assertDoesNotExist()
        open()
        rule.runOnIdle { eligible.value = false }
        reading("close").assertDoesNotExist()
        reading("open").assertDoesNotExist()
        rule.runOnIdle { eligible.value = true }
        reading("close").assertDoesNotExist()
        open()
        rule.runOnIdle { current.value = original.copy(state = original.state.copy(symptoms = Symptoms(chest = true))) }
        reading("close").assertDoesNotExist()
        reading("open").assertDoesNotExist()
    }
}
