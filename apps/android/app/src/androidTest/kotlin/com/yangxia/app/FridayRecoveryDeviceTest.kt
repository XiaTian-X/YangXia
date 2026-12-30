package com.yangxia.app

import android.util.Log
import androidx.activity.ComponentActivity
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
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
    private fun waitForCanvas() {
        rule.waitUntil(5000) { tag("recovery-figure-canvas").isDisplayed() }
        tag("recovery-figure-canvas").assertIsDisplayed()
    }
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
            if (position.side == 2) {
                tag("stretch-show-figure").assertDoesNotExist()
                tag("recovery-figure-canvas").assertDoesNotExist()
                tag("guide-text-only").assertExists()
            } else tag("recovery-figure-canvas").assertExists()
            tag("recovery-voice").assertExists()
            if (index == 5) rule.onNodeWithText("左脚踝搭在右膝", substring = true).assertExists()
            if (index == 14) {
                rule.onNodeWithText("左手从右手和身体之间穿过去", substring = true).assertExists()
                rule.onNodeWithText("右手支撑，左手从右手与身体之间穿过", substring = true).assertDoesNotExist()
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
                if (index == 16) {
                    rule.onNodeWithContentDescription("站姿猫牛式", substring = true).assertExists()
                    tap("alternative-switch")
                }
                if (index >= 15) tag("recovery-figure-canvas").assertContentDescriptionEquals("背阔肌 · 侧面、斜前方")
                else tag("recovery-figure-canvas").assertDoesNotExist()
                tag("recovery-back").performClick()
                ready()
                tag("recovery-voice").assertDoesNotExist()
                tag("recovery-figure-canvas").assertDoesNotExist()
                tap("recovery-original")
                ready("recovery-voice-item")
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
        tag("recovery-figure-play").assertTextEquals("看示范")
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
        rule.onNodeWithContentDescription("站姿猫牛式", substring = true).assertExists()
        tap("alternative-switch")
        tag("recovery-figure-canvas").assertContentDescriptionEquals("背阔肌 · 侧面、斜前方")
        tag("stretch-timer").assertDoesNotExist()
        tag("recovery-manual").assertDoesNotExist()
        tag("stretch-preview-close").performClick()
    }

    @Test fun alternativeChapterPreviewKeepsThePerSideTimeForThisSequence() {
        open(preview = true)
        tap("stretch-preview-0")
        tap("preview-alternative-髋屈肌 · 跪姿弓步")
        tag("recovery-alternative-title").assertTextEquals("站姿弓步 · 每侧 30 秒")
        tap("stretch-preview-1")
        tap("preview-alternative-胸椎旋转 · 穿针")
        tag("recovery-alternative-title").assertTextEquals("站姿穿针 · 每侧 30 秒")
        tap("preview-alternative-胸椎旋转 · 穿针")
        tap("preview-alternative-婴儿式")
        tag("recovery-alternative-title").assertTextEquals("背阔肌拉伸 · 30 秒")
        tap("stretch-preview-2")
        tap("preview-alternative-猫牛式和婴儿式")
        tag("recovery-alternative-title").assertTextEquals("站姿猫牛式和背阔肌拉伸")
        rule.onNodeWithText("两项仍共用 4 分钟，自行换项。").assertExists()
        tag("stretch-timer").assertDoesNotExist()
        tag("recovery-manual").assertDoesNotExist()
        tag("stretch-preview-close").performClick()
    }

    @Test fun pausedAlternativeDoesNotBringBackOriginalMediaOnNextSide() {
        open()
        repeat(6) { ready(); tap("recovery-manual") }
        ready()
        tag("stretch-timer").performClick()
        rule.waitUntil(5000) { rule.onAllNodesWithText("29").fetchSemanticsNodes().isNotEmpty() }
        tag("stretch-timer").performClick()
        ready("recovery-alternative")
        val before = tag("stretch-chapter").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text]
        tap("recovery-alternative")
        tag("stretch-chapter").assertTextContains("已暂停", substring = true)
        tag("recovery-back").performClick()
        assertEquals(before, tag("stretch-chapter").fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text])
        tag("stretch-timer").assertTextEquals("继续")
        tap("recovery-manual")
        ready()
        tag("stretch-chapter").assertTextContains("下肢灵活性", substring = true)
        tag("stretch-timer").assertTextEquals("开始计时")
        tag("recovery-original").assertExists()
        tag("recovery-voice").assertDoesNotExist()
        tag("recovery-figure").assertDoesNotExist()
        tap("recovery-original")
        tag("guide-text-only").assertExists()
        tag("stretch-exit").performClick()
    }

    @Test fun runningHoldsAreStillAndClosingIsNeverInferred() {
        open()
        for (i in 0..16) {
            ready()
            if (i == 10 || i >= 15) {
                tag("stretch-timer").performClick()
                rule.onNodeWithText("暂停").assertExists()
                tag("recovery-figure-play").assertDoesNotExist()
                tag("recovery-figure-seek").assertDoesNotExist()
                tag("stretch-show-figure").assertDoesNotExist()
                if (i < 16) {
                    tag("recovery-figure-still").assertIsDisplayed()
                    waitForCanvas()
                } else tag("recovery-figure-canvas").assertDoesNotExist()
                tag("stretch-timer").performClick()
                ready()
                tag("recovery-figure-still").assertDoesNotExist()
                tag("recovery-figure-play").assertTextEquals("看示范")
            }
            tap("recovery-manual")
        }
    }

    @Test fun warmupAndPracticeUseOnlyTheirOwnItemsAndExtras() {
        val current = mutableStateOf("A" to true)
        rule.setContent {
            YangXiaTheme {
                val (day, warm) = current.value
                val original = (if (warm) spec.warmups else spec.stretches).getValue(day)
                androidx.compose.runtime.key(day, warm) { PracticePreview(spec, FRIDAY_PRODUCT, original, day, warm) }
            }
        }
        for (day in listOf("A", "B", "C")) {
            rule.runOnIdle { current.value = day to true }
            tag("practice-preview-open").performClick()
            rule.onNodeWithText(STRETCH_RISE_NOTE).assertDoesNotExist()
            tap("practice-step-4")
            tap("preview-alternative-猫牛式")
            val notice = tag("recovery-alternative-text")
            notice.assertTextContains("6 次。双手扶", substring = true)
            notice.assertTextContains("吸气，塌腰抬头", substring = true)
            notice.assertTextContains("做不满次数就少做", substring = true)
            if (day == "C") notice.assertTextContains("猫牛式加 5 次", substring = true)
            rule.onNodeWithContentDescription("站姿猫牛式", substring = true).assertExists()
            tap("practice-note")
            tag("recovery-figure-canvas").assertExists()
            rule.onNodeWithContentDescription("站姿猫牛式", substring = true).assertDoesNotExist()
            if (day == "C") tap("recovery-figure-letter-2")
            tag("stretch-timer").assertDoesNotExist()
            tag("practice-preview-close").performClick()
        }
        rule.runOnIdle { current.value = "D" to true }
        tag("practice-preview-open").assertDoesNotExist()
        for (day in listOf("B", "C", "D")) {
            rule.runOnIdle { current.value = day to false }
            tag("practice-preview-open").performClick()
            rule.onNodeWithText(STRETCH_RISE_NOTE).assertExists()
            tap("practice-step-0")
            tag("recovery-figure-canvas").assertExists()
            if (day == "B") { tap("practice-step-3"); tap("recovery-figure-wrist-1") }
            if (day == "C") {
                tap("practice-step-2")
                tap("preview-alternative-胸椎旋转 · 穿针")
                tag("recovery-alternative-title").assertTextEquals("站姿穿针 · 每侧 20 秒")
                tap("practice-step-3")
                tap("preview-alternative-婴儿式")
                tag("recovery-alternative-title").assertTextEquals("背阔肌拉伸 · 20 秒")
            }
            tag("practice-note").assertDoesNotExist()
            tag("recovery-manual").assertDoesNotExist()
            tag("practice-preview-close").performClick()
        }
    }

    @Test fun warmupFirstMustStopTheLessonAndNeverCountsAnOpenAsCompletion() {
        val base = dayFixture("demo", "a18", "synthetic", blankDay())
        val view = base.copy(cache = base.cache.copy(spec = dayJson.encodeToString(spec)), spec = spec)
        var stops = 0
        val sequence = spec.warmups.getValue("A")
        rule.setContent {
            val actions = DayActions(DayScreen(view), fixtureActions(view.profileId, spec.age, view.state).rules,
                { _, _ -> error("未确认") }, { _, _, _ -> error("不得代答") }, { _, _ -> error("不得开练") }, {},
                stopLessonReading = { ++stops > 1 }, freshDay = { view })
            YangXiaTheme {
                StretchGuide(view, sequence, "跟做本次热身", actions, warmup = true, product = FRIDAY_PRODUCT, guideKey = "A") {
                    error("查看不记完成")
                }
            }
        }
        tag("warmup-open").performClick()
        rule.onNodeWithText("还没确认课前朗读已停止", substring = true).assertExists()
        tag("stretch-next").assertDoesNotExist()
        tag("warmup-open").performClick()
        rule.onNodeWithText("还没确认课前朗读已停止", substring = true).assertDoesNotExist()
        rule.onNodeWithText("提前结束").performClick()
        assertEquals(2, stops)
    }

    @Test fun temporaryGuideHasNoAppointmentOrElectiveControls() {
        val state = blankDay().copy(decision = "按非训练日过", allowedRelax = listOf("stretch"))
        val base = dayFixture("demo", "a18", "synthetic", state)
        val view = base.copy(cache = base.cache.copy(spec = dayJson.encodeToString(spec)), spec = spec)
        rule.setContent {
            val actions = DayActions(DayScreen(view), fixtureActions(view.profileId, spec.age, state).rules,
                { _, _ -> error("不能自动登记") }, { _, _, _ -> error("不能代答") }, { _, _ -> error("不得开练") }, {},
                freshDay = { view })
            YangXiaTheme {
                StretchGuide(view, guide, "查看放松", actions, "stretch", product = FRIDAY_PRODUCT) {
                    error("查看不记完成")
                }
            }
        }
        tag("stretch-open").performClick()
        ready("recovery-figure-play")
        tag("recovery-voice").assertDoesNotExist()
        tag("recovery-manual").assertDoesNotExist()
        tag("stretch-no-credit").assertDoesNotExist()
        tag("stretch-rise-note").assertTextEquals(STRETCH_RISE_NOTE)
        tag("stretch-chapter").assertIsDisplayed().assertTextContains("每侧 30 秒", substring = true)
        rule.onNodeWithText(guide.steps.first().text).assertIsDisplayed()
        tag("stretch-show-figure").assertIsDisplayed().performClick()
        waitForCanvas()
        tag("recovery-figure-play").assertTextEquals("看示范")
        rule.onNodeWithText("提前结束").performClick()
        tag("stretch-open").assertExists()
    }

    @Test fun childAlternativeThenClosingIsIndependentAndExplicit() {
        open()
        repeat(15) { ready(); tap("recovery-manual") }
        ready()
        tap("recovery-alternative")
        tag("recovery-figure-canvas").assertContentDescriptionEquals("背阔肌 · 侧面、斜前方")
        tag("recovery-back").performClick()
        tag("recovery-voice").assertDoesNotExist()
        tap("recovery-manual")
        ready()
        tag("stretch-chapter").assertTextContains("共用 4 分钟", substring = true)
        rule.onNodeWithText("婴儿式。跪坐，上身趴下双臂前伸，额头触地。", substring = true).assertExists()
        rule.onNodeWithText("照上一项", substring = true).assertDoesNotExist()
        tag("recovery-voice-item").assertExists()
        tag("recovery-original").assertDoesNotExist()
        tag("stretch-show-figure").assertIsDisplayed().performClick()
        waitForCanvas()
        tag("recovery-figure-close-0").assertIsSelected()
        tap("recovery-alternative")
        tap("alternative-switch")
        val latBreath = guide.steps.last().breathing.substringBefore("；")
        rule.onNodeWithText(latBreath).assertExists()
        tag("recovery-back").performClick()
        rule.onNodeWithText("站姿猫牛式 · 双手扶", substring = true).assertExists()
        rule.onNodeWithText(latBreath, substring = true).assertExists()
        tag("recovery-voice-item").assertDoesNotExist()
        tag("recovery-figure-canvas").assertDoesNotExist()
        rule.onNodeWithText("30 秒", substring = true).assertDoesNotExist()
        tag("stretch-exit").performClick()
    }

    @Test fun warmupReturnRetainsOnlyCatDoseAndBreathWithoutTimer() {
        val current = spec.warmups.getValue("C")
        val base = dayFixture("sample", "a18", "synthetic")
        val v = base.copy(cache = base.cache.copy(spec = dayJson.encodeToString(spec)), spec = spec)
        rule.setContent {
            val actions = DayActions(DayScreen(v), fixtureActions(v.profileId, spec.age, v.state).rules,
                { _, _ -> error("查看不得记录") }, { _, _, _ -> error("不得代答") }, { _, _ -> error("不得开课") },
                {}, freshDay = { v })
            YangXiaTheme {
                StretchGuide(v, current, "跟做本次热身", actions, warmup = true, product = FRIDAY_PRODUCT, guideKey = "C") {
                    error("不能自动确认热身")
                }
            }
        }
        tag("warmup-open").performClick()
        repeat(4) { ready("stretch-next"); tag("stretch-next").performClick() }
        ready("recovery-alternative")
        tap("recovery-alternative")
        tag("recovery-alternative-text").assertTextContains("猫牛式加 5 次", substring = true)
        tag("recovery-back").performClick()
        val note = rule.onNodeWithText("6 次。双手扶", substring = true)
        note.assertTextContains("猫牛式加 5 次", substring = true)
        note.assertTextContains("呼气，弓背低头", substring = true)
        note.assertTextContains("做不满次数就少做", substring = true)
        rule.onNodeWithText("计时不自动记录", substring = true).assertDoesNotExist()
        rule.onNodeWithText("四足跪姿", substring = true).assertDoesNotExist()
        tag("stretch-timer").assertDoesNotExist()
        tag("recovery-figure-canvas").assertDoesNotExist()
        tag("stretch-show-figure").assertDoesNotExist()
        tap("recovery-original")
        tag("stretch-show-figure").assertIsDisplayed()
        rule.onNodeWithText("提前结束").performClick()
    }

    @Test fun largeTextPutsActualCooldownAndJumpAheadOfNotes() {
        val day = mutableStateOf("B")
        val base = dayFixture("sample", "a18", "synthetic")
        val v = base.copy(cache = base.cache.copy(spec = dayJson.encodeToString(spec)), spec = spec)
        rule.setContent {
            val actions = DayActions(DayScreen(v), fixtureActions(v.profileId, spec.age, v.state).rules,
                { _, _ -> error("查看不得记录") }, { _, _, _ -> error("不得代答") }, { _, _ -> error("不得开课") },
                {}, freshDay = { v })
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.4f)) {
                YangXiaTheme {
                    StretchGuide(v, spec.stretches.getValue(day.value), "跟做本次练后整理", actions,
                        product = FRIDAY_PRODUCT, guideKey = day.value) { error("查看不能登记") }
                }
            }
        }
        for (key in listOf("B", "C", "D")) {
            rule.runOnIdle { day.value = key }
            tag("stretch-open").performClick()
            ready("stretch-show-figure")
            val item = spec.stretches.getValue(key).steps.first()
            tag("stretch-chapter").assertIsDisplayed().assertTextContains("20 秒", substring = true)
            tag("stretch-timer").assertIsDisplayed()
            rule.onNodeWithText("提前结束").assertIsDisplayed()
            val prompt = rule.onNodeWithText(item.text).assertIsDisplayed()
            val notes = tag("stretch-notes-title").assertExists()
            org.junit.Assert.assertTrue(prompt.getUnclippedBoundsInRoot().top < notes.getUnclippedBoundsInRoot().top)
            tag("stretch-show-figure").assertIsDisplayed().performClick()
            waitForCanvas()
            tag("recovery-figure-play").assertTextEquals("看示范")
            if (key == "C") {
                tag("stretch-timer").performClick()
                rule.waitUntil(5000) { rule.onAllNodesWithText("20").fetchSemanticsNodes().isEmpty() }
                tag("stretch-timer").assertIsDisplayed().assertTextEquals("暂停")
                tag("stretch-chapter").assertIsDisplayed().assertTextContains("秒", substring = true)
                rule.onNodeWithText("提前结束").assertIsDisplayed()
                tag("recovery-figure-still").assertIsDisplayed()
                waitForCanvas()
                tag("stretch-timer").performClick()
                tag("stretch-chapter").assertIsDisplayed().assertTextContains("已暂停", substring = true)
                tag("stretch-timer").assertIsDisplayed().assertTextEquals("继续")
                tag("stretch-show-figure").assertIsDisplayed()
                tag("recovery-figure-still").assertDoesNotExist()
            }
            rule.onNodeWithText("提前结束").performClick()
        }
    }
}
