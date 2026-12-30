package com.yangxia.app

import android.util.Log
import androidx.activity.ComponentActivity
import com.yangxia.app.audio.LessonReader
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.*
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 在合成的本人原机开始回执上，实际点开章节、图示与讲解。翻页和退出都没有打卡权限。 */
@RunWith(AndroidJUnit4::class)
class FridayRecoveryDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val date = "2026-11-06"
    private val selected = Assignment("friday", date, "recovery", relaxId = "stretch",
        start = "20:00", end = "20:20", activityState = "started", elective = "full-stretch")
    private val plan = PlanCalendar(true, false, listOf(
        Assignment("noon", date, "recovery", relaxId = "lunch", start = "12:30", end = "12:45"),
        Assignment("eve", date, "recovery", relaxId = "walk", start = "19:10", end = "19:30"),
        selected,
    ), pilot = true, templateHash = "sample", weekStart = "2026-11-02", weekEnd = "2026-11-08",
        fridayRecoveryOn = date, fridayRecoveryOwnerOn = date)
    private val spec by lazy {
        val raw = InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json")
            .bufferedReader().use { dayJson.parseToJsonElement(it.readText()) }
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue(FRIDAY_PRODUCT)
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).copy(version = 1, week = 2)
    }
    private val guide get() = spec.stretches.getValue("rest")
    private val stale = mutableStateOf(false)
    private fun tag(name: String) = rule.onNodeWithTag(name)
    private fun tap(name: String) = tag(name).performScrollTo().performClick()
    private fun ready(name: String = "recovery-manual") {
        rule.waitUntil(10_000) {
            rule.onAllNodes(hasTestTag(name) and isEnabled()).fetchSemanticsNodes().size == 1
        }
    }

    private fun open(preview: Boolean = false) {
        val state = blankDay().copy(date = date, calendar = plan)
        val base = dayFixture("sample", "a18", "synthetic", state)
        val v = base.copy(cache = base.cache.copy(spec = dayJson.encodeToString(spec)), spec = spec)
        assertNotNull(v.recoveryLesson(selected.id))
        rule.setContent {
            val actions = DayActions(DayScreen(v), fixtureActions(v.profileId, spec.age, state).rules,
                { _, _ -> error("查看引导不得打卡") }, { _, _, _ -> error("不得代答") },
                { _, _ -> error("不得开主课") }, {}, offline = true,
                speechDevice = DevicePrefs(voiceVol = 65, cueVol = 35, breathVol = 0),
                freshDay = { if (stale.value) null else v })
            YangXiaTheme {
                if (preview) StretchPreview(guide, stretchChapters(FRIDAY_PRODUCT, spec, guide, "rest"),
                    afterPractice = false, elective = true)
                else StretchGuide(v, guide, "重新打开引导", actions, "stretch",
                    assignmentId = selected.id, product = FRIDAY_PRODUCT, guideKey = "rest") {
                    error("退出不能写入")
                }
            }
        }
        if (preview) tag("stretch-preview-open").performClick()
        else {
            tag("stretch-open").performClick()
            ready()
        }
    }

    @Test fun inspectAllSeventeenPositionsWithoutUsingAHandDuringTheHold() {
        open()
        assertEquals(17, guide.ordered().size)
        guide.ordered().forEachIndexed { index, position ->
            ready()
            rule.onNodeWithText("${index + 1} / 17  ${position.title}").assertExists()
            tag("recovery-figure-canvas").assertExists()
            tag("recovery-voice").assertExists()
            if (index == 5) rule.onNodeWithText("左脚踝搭在右膝", substring = true).assertExists()
            if (index == 14) {
                rule.onNodeWithText("左手从右手和身体之间穿过去", substring = true).assertExists()
                rule.onNodeWithText("右手支撑，左手从右手与身体之间穿过", substring = true).assertExists()
            }
            if (index == 16) {
                tap("recovery-figure-close-1")
                tag("recovery-figure-canvas").assertContentDescriptionEquals("婴儿式 · 侧面、斜前方")
            }
            if (position.step.hasRecoveryAlternative) {
                tap("recovery-alternative")
                tag("stretch-timer").assertDoesNotExist()
                tag("recovery-voice").assertDoesNotExist()
                tag("recovery-alternative-text").assertExists()
                if (index >= 15) tag("recovery-figure-canvas").assertContentDescriptionEquals("背阔肌 · 侧面、斜前方")
                else tag("recovery-figure-canvas").assertDoesNotExist()
                tag("recovery-back").performClick()
                ready()
            }
            tap("recovery-manual")
        }
        tag("stretch-chapter").assertDoesNotExist()
        tag("stretch-open").assertExists()
    }

    @Test fun actualDeviceReadoutStopsOrKeepsTheOfflineText() {
        open()
        ready("recovery-voice-item")
        ready("recovery-figure-play")
        tap("recovery-voice-item")
        rule.waitUntil(15_000) {
            RecoveryReading.active?.state == LessonReader.State.PLAYING ||
                rule.onAllNodes(hasTestTag("recovery-voice-hint") and hasText("请看文字", substring = true))
                    .fetchSemanticsNodes().isNotEmpty()
        }
        if (RecoveryReading.active?.state == LessonReader.State.PLAYING) {
            Log.i("FridayRecoveryTest", "offline reader PLAYING")
            tap("recovery-voice-stop")
        } else {
            tag("recovery-voice-hint").assertTextContains("请看文字", substring = true)
            Log.i("FridayRecoveryTest", "device text fallback")
        }
        rule.waitUntil(10_000) { RecoveryReading.active == null }
        rule.onNodeWithText(guide.steps.first().text).assertExists()
        tag("stretch-exit").performClick()
        tag("recovery-voice").assertDoesNotExist()
    }

    @Test fun guideHidesMediaDuringTimingAndStopsWhenSourceChanges() {
        open()
        tap("recovery-figure-play")
        tag("stretch-timer").performClick()
        tag("recovery-manual").assertDoesNotExist()
        tag("recovery-figure-canvas").assertDoesNotExist()
        tag("recovery-voice").assertDoesNotExist()
        rule.waitUntil(5_000) {
            rule.onAllNodes(hasTestTag("stretch-chapter") and hasText("秒", substring = true))
                .fetchSemanticsNodes().isNotEmpty() && rule.onAllNodesWithText("30").fetchSemanticsNodes().isEmpty()
        }
        rule.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
        rule.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        ready()
        tag("stretch-timer").assertTextEquals("继续")
        tag("recovery-figure-play").assertTextEquals("播放图示")
        rule.runOnIdle { stale.value = true }
        rule.waitUntil(10_000) { rule.onAllNodesWithText("已停止").fetchSemanticsNodes().isNotEmpty() }
        tag("recovery-voice").assertDoesNotExist()
        tag("recovery-figure-canvas").assertDoesNotExist()
        tag("stretch-exit").performClick()
    }

    @Test fun readingBeforeRegistrationDoesNotHaveAStartOrCompletionAction() {
        open(preview = true)
        tap("stretch-preview-2")
        tap("recovery-figure-close-1")
        tap("preview-alternative-猫牛式和婴儿式")
        tag("recovery-figure-canvas").assertContentDescriptionEquals("背阔肌 · 侧面、斜前方")
        tag("stretch-timer").assertDoesNotExist()
        tag("recovery-manual").assertDoesNotExist()
        tag("stretch-preview-close").performClick()
    }
}
