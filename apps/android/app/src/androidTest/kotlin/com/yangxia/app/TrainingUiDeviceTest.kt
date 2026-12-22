package com.yangxia.app

import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.database.sqlite.SQLiteDatabase
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsNotSelected
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.*
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.player.CoachingDto
import com.yangxia.app.player.CourseBlockDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.CuesDto
import com.yangxia.app.player.ExplainDto
import com.yangxia.app.player.FigureFrame
import com.yangxia.app.player.LiveFrame
import com.yangxia.app.player.MotionClipMetaDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.player.ReminderDto
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.YangXiaDatabase
import com.yangxia.app.ui.screens.ExplainPanel
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.screens.TrainingChrome
import com.yangxia.app.ui.screens.WORKOUT_SAFETY_TEXT
import com.yangxia.app.ui.screens.WorkoutScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 阶段 9（9e、9f）真机核对：培训期的呼吸练习、讲解两屏（竖屏、横屏、短窗口）都在屏幕里、互不重叠；
 * 讲解照进度一项项走、能点别的项先看再回来；只显示时时间照留；今天页一天拆成几部分按顺序解锁；
 * Room 1 → 2 → 3 → 4 迁移不丢没传上的练习记录；本机的中文语音真能念讲解。位置打到 logcat（标签 TrainingUi）。
 */
@RunWith(AndroidJUnit4::class)
class TrainingUiDeviceTest {

    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val json = Json { ignoreUnknownKeys = true }
    private val testAssets = InstrumentationRegistry.getInstrumentation().context.assets
    private val appContext = InstrumentationRegistry.getInstrumentation().targetContext

    @After
    fun restoreOrientation() {
        rule.activityRule.scenario.onActivity { it.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED }
    }

    // ---------- 样例：黄金测试集里的培训期课程（第 1 / 2 部分，带要领卡、呼吸练习），用真机上的 QuickJS 排时间轴 ----------

    private class Fixture(val plan: PlayerPlanResultDto, val courseJson: JsonObject)

    private fun fixture(): Fixture = runBlocking {
        val golden = json.parseToJsonElement(testAssets.open("golden-player.json").bufferedReader().use { it.readText() }).jsonObject
        val case = golden["cases"]!!.jsonArray.map { it.jsonObject }.first { it["id"]!!.jsonPrimitive.content == "training-part-locked" }
        val provider = QuickJsTimelineProvider({ appContext.assets.open("player-runtime.js").bufferedReader().use { it.readText() } })
        val plan = try {
            provider.buildPlayerPlan(case["course"]!!.toString(), case["devicePrefs"]?.toString() ?: "{}", case["userPatch"]?.toString())
        } finally {
            provider.close()
        }
        Fixture(plan, case["course"]!!.jsonObject)
    }

    private fun eventTime(f: Fixture, state: String, pick: (com.yangxia.app.player.TimelineEventDto) -> Boolean = { true }): Double {
        val ev = f.plan.timeline.events.firstOrNull { it.state == state && pick(it) }
        assertNotNull("样例课程里要有 $state 的时刻", ev)
        return ev!!.time
    }

    private fun state(f: Fixture, t: Double, narration: Boolean) = WorkoutSessionState(
        status = WorkoutPhaseStatus.PLAYING,
        profileCode = "小夏",
        course = f.plan.course,
        plan = f.plan,
        elapsedSec = t,
        narrationOn = narration,
        narrating = narration,
    )

    // ---------- 位置核对（和 Mi6UiLayoutTest 同一套） ----------

    private fun bounds(tag: String): Rect = rule.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot

    private fun safe(content: @Composable () -> Unit) {
        rule.setContent { YangXiaTheme { Box(Modifier.fillMaxSize().safeDrawingPadding().testTag("safe-area")) { content() } } }
    }

    private fun dp(px: Float) = px / appContext.resources.displayMetrics.density
    private fun describe(name: String, r: Rect) = "$name=[${dp(r.left).toInt()},${dp(r.top).toInt()} ${dp(r.width).toInt()}×${dp(r.height).toInt()}dp]"

    /** 截一张图放进应用的缓存目录（training-shots/），核对时用 run-as 取出来和设计稿对照。 */
    private fun shot(name: String) {
        val bmp = rule.onRoot().captureToImage().asAndroidBitmap()
        val dir = java.io.File(appContext.cacheDir, "training-shots").apply { mkdirs() }
        java.io.File(dir, "$name.png").outputStream().use { bmp.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }
    }

    private fun assertTextFits(text: String) {
        val node = rule.onNodeWithText(text, useUnmergedTree = true).assertIsDisplayed().fetchSemanticsNode()
        val layouts = mutableListOf<TextLayoutResult>()
        node.config[SemanticsActions.GetTextLayoutResult].action!!.invoke(layouts)
        layouts.single().assertFullText()
    }

    private fun assertLayout(screen: String, tags: List<String>, window: String = "safe-area") {
        shot(screen)
        val root = bounds(window)
        assertTextFits(WORKOUT_SAFETY_TEXT)
        val rects = tags.associateWith { bounds(it) }
        Log.i("TrainingUi", "$screen ${android.os.Build.MODEL} ${describe("安全区", root)}；" + rects.entries.joinToString("；") { describe(it.key, it.value) })
        for ((tag, r) in rects) {
            assertTrue("$screen：$tag 没有显示出来（${describe(tag, r)}）", r.width > 1f && r.height > 1f)
            val tol = 1f
            assertTrue(
                "$screen：$tag 超出屏幕（${describe(tag, r)}，窗口 ${dp(root.width).toInt()}×${dp(root.height).toInt()}dp）",
                r.left >= root.left - tol && r.top >= root.top - tol && r.right <= root.right + tol && r.bottom <= root.bottom + tol,
            )
        }
        val list = rects.entries.toList()
        for (i in list.indices) for (j in i + 1 until list.size) {
            val (a, ra) = list[i]
            val (b, rb) = list[j]
            val inter = ra.intersect(rb)
            assertFalse("$screen：$a 和 $b 重叠（${describe(a, ra)}、${describe(b, rb)}）", inter.width > 1f && inter.height > 1f)
        }
    }

    private fun setOrientation(landscape: Boolean) {
        rule.activityRule.scenario.onActivity {
            it.requestedOrientation = if (landscape) ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
        }
        val want = if (landscape) Configuration.ORIENTATION_LANDSCAPE else Configuration.ORIENTATION_PORTRAIT
        rule.waitUntil(10_000) {
            var ok = false
            rule.activityRule.scenario.onActivity { ok = it.resources.configuration.orientation == want && it.window.decorView.width > 0 }
            ok
        }
    }

    private fun stateDesc(tag: String): String? =
        rule.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().config.getOrNull(SemanticsProperties.StateDescription)

    private val controls = listOf("workout-pause", "workout-stage-上一段", "workout-stage-下一段", "workout-safety")

    // ---------- 呼吸练习 ----------

    private val breathTags = listOf("training-header", "workout-segments", "breath-ring", "breath-count", "breath-text", "workout-next-card") + controls

    @Test
    fun breathingPortraitFits() {
        val f = fixture()
        setOrientation(landscape = false)
        val t = eventTime(f, "breathing") { it.view.practice?.phase == "exhale" } + 0.5
        safe { WorkoutScreen(state(f, t, narration = false), emptyMap(), emptyMap(), {}, {}, {}, {}) }
        rule.waitForIdle()
        assertLayout("呼吸练习竖屏", breathTags)
        rule.onNodeWithText("呼吸练习").assertExists()
        // 次数照课程里呼吸练习的 count（样例是 2 次），第一次呼气时显示第 1 次
        val count = f.plan.course.coaching?.breathing?.count
        assertNotNull(count)
        rule.onNodeWithText("第 1 / $count 次").assertExists()
        assertTextFits("请看呼吸要领，跟随节拍练习")
        val ring = rule.onNodeWithTag("breath-ring").fetchSemanticsNode().config.getOrNull(SemanticsProperties.ContentDescription)?.joinToString()
        assertTrue("环上写的是呼气：$ring", ring?.startsWith("呼气") == true)
        // 呼吸练习原文整段在（只显示时照样能读全）
        val text = f.plan.course.coaching?.breathing?.text.orEmpty()
        assertTrue(text.isNotBlank())
        rule.onNodeWithText(text).assertExists()
    }

    @Test
    fun breathingLandscapeFits() {
        val f = fixture()
        setOrientation(landscape = true)
        val t = eventTime(f, "breathing") + 1.0
        var finishes = 0
        var reading by mutableStateOf(true)
        safe { WorkoutScreen(state(f, t, narration = true).copy(narrating = reading), emptyMap(), emptyMap(), {}, {}, {}, { finishes++ }) }
        rule.waitForIdle()
        assertLayout("呼吸练习横屏", listOf("workout-segments", "breath-ring", "breath-count", "breath-text", "workout-next-card") + controls)
        assertTrue("横屏：环在原文左边", bounds("breath-ring").right <= bounds("breath-text").left)
        assertTrue("横屏：暂停在原文右边", bounds("workout-pause").left >= bounds("breath-text").right)
        rule.onNodeWithText("正在念这段话").assertExists()
        reading = false
        assertTextFits("请看呼吸要领，跟随节拍练习")
        rule.onNodeWithTag("workout-end").performClick()
        assertEquals(0, finishes)
        assertTextFits("确认结束")
        rule.onNodeWithTag("workout-end").performClick()
        assertEquals(1, finishes)
    }

    // ---------- 讲解 ----------

    private val explainTags = listOf("training-header", "workout-segments", "workout-motion", "explain-tabs", "explain-content", "explain-timer", "workout-next-card") + controls

    @Test
    fun explainPortraitFitsAndFollowsProgress() {
        val f = fixture()
        setOrientation(landscape = false)
        val ev = f.plan.timeline.events.first { it.state == "explain" && it.view.explain?.itemIndex == 0 }
        val total = ev.view.explain!!.total
        var t by mutableStateOf(ev.time + 0.5)
        safe { WorkoutScreen(state(f, t, narration = false), emptyMap(), emptyMap(), {}, {}, {}, {}) }
        rule.waitForIdle()
        assertLayout("讲解竖屏", explainTags)
        assertEquals("刚开始讲：呼吸", "讲解 呼吸", stateDesc("explain-content"))
        rule.onNodeWithText("本机没有中文语音：只显示，时间照留").assertExists()
        // 只显示时时间照留：一共几秒照时间轴
        rule.onNodeWithText("，共 $total 秒", substring = true).assertExists()
        rule.onNodeWithText("秒 ，", substring = true).assertDoesNotExist()
        // 点"错误"先看，再回到正在讲的
        rule.onNodeWithTag("explain-tab-3").performClick()
        assertEquals("讲解 错误", stateDesc("explain-content"))
        rule.onNodeWithTag("explain-back", useUnmergedTree = true).performClick()
        assertEquals("讲解 呼吸", stateDesc("explain-content"))
        // 快讲完：走到发力
        t = ev.time + total - 0.3
        rule.waitForIdle()
        assertEquals("讲解 发力", stateDesc("explain-content"))
        Log.i("TrainingUi", "讲解 $total 秒，竖屏核对完")
    }

    @Test
    fun explainLandscapeFits() {
        val f = fixture()
        setOrientation(landscape = true)
        val t = eventTime(f, "explain") + 0.5
        safe { WorkoutScreen(state(f, t, narration = true), emptyMap(), emptyMap(), {}, {}, {}, {}) }
        rule.waitForIdle()
        assertLayout("讲解横屏", listOf("workout-motion", "explain-tabs", "explain-content", "explain-timer", "workout-next-card") + controls)
        assertTrue("横屏：动作示意在要领卡左边", bounds("workout-motion").right <= bounds("explain-content").left)
        assertTrue("横屏：暂停在要领卡右边", bounds("workout-pause").left >= bounds("explain-content").right)
        rule.onNodeWithText("正在念要领").assertExists()
    }

    @Test
    fun landscapeAtLargeFontKeepsControlsAndTrainingVisible() {
        val f = fixture()
        setOrientation(landscape = true)
        var t by mutableStateOf(eventTime(f, "breathing") + 0.2)
        safe {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.5f)) {
                Box(Modifier.size(640.dp, 320.dp).testTag("large-window")) {
                    WorkoutScreen(state(f, t, narration = false), emptyMap(), emptyMap(), {}, {}, {}, {})
                }
            }
        }
        val buttons = controls + listOf("workout-left", "workout-end")
        assertLayout("大字横屏呼吸练习", listOf("workout-segments", "breath-ring", "breath-count", "breath-text") + buttons, "large-window")
        val ring = bounds("breath-ring")
        assertEquals(ring.width, ring.height, 1f)
        val b = checkNotNull(f.plan.course.coaching?.breathing)
        listOf("吸气", "秒", "第 1 / ${b.count} 次", "上一段", "暂停", "下一段", "结束").forEach(::assertTextFits)
        rule.onNodeWithText(b.text).performScrollTo().assertIsDisplayed()
        t = eventTime(f, "explain") + 0.2
        assertLayout("大字横屏讲解", listOf("workout-motion", "explain-tabs", "explain-content", "explain-timer") + buttons, "large-window")
        assertTextFits("本机没有中文语音：只显示，时间照留")
        rule.onNodeWithTag("explain-tab-3").performClick()
        assertEquals("讲解 错误", stateDesc("explain-content"))
        rule.onNodeWithTag("workout-end").performClick()
        assertTextFits("确认结束")
    }

    @Test
    fun shortWindowKeepsBreathingAndExplanationReadable() {
        val f = fixture()
        setOrientation(landscape = false)
        // 只加长样例的讲解正文，核对切标签与更新倒计时时的滚动位置。
        val course = f.plan.course.copy(blocks = f.plan.course.blocks.map { block ->
            block.copy(items = block.items.map { item ->
                item.copy(cues = item.cues?.let { it.copy(points = it.points.repeat(16), errors = it.errors.repeat(16)) })
            })
        })
        val clips = json.parseToJsonElement(testAssets.open("data/motions.json").bufferedReader().use { it.readText() })
            .jsonObject.getValue("clips").jsonObject
        val id = checkNotNull(course.allItems().first().figure)
        val clip = clips.getValue(id).jsonObject
        val raw = mapOf(id to clip.getValue("lottie").toString())
        val meta = mapOf(id to json.decodeFromJsonElement(MotionClipMetaDto.serializer(), clip))
        var t by mutableStateOf(eventTime(f, "breathing") + 0.2)
        safe {
            Box(Modifier.size(320.dp, 420.dp).testTag("short-window")) {
                WorkoutScreen(state(f, t, narration = false).copy(course = course), raw, meta, {}, {}, {}, {})
            }
        }
        assertLayout("短窗口呼吸练习", breathTags - "workout-next-card" + "breath-posture", "short-window")
        val ring = bounds("breath-ring")
        assertEquals(ring.width, ring.height, 1f)
        rule.onNodeWithText(course.coaching!!.breathing!!.text).performScrollTo().assertIsDisplayed()
        t = eventTime(f, "explain") + 0.1
        rule.waitUntil(8_000) { stateDesc("workout-motion-lottie")?.startsWith("动图已载入 $id ") == true }
        assertLayout("短窗口讲解", explainTags - "workout-next-card", "short-window")
        rule.onNodeWithText("动作示范 · 循环演示").assertIsDisplayed()
        rule.onNodeWithText("本机没有中文语音：只显示，时间照留").assertIsDisplayed()
        fun scrollY() = rule.onNodeWithTag("explain-content", useUnmergedTree = true)
            .fetchSemanticsNode().config[SemanticsProperties.VerticalScrollAxisRange].value()
        rule.onNodeWithTag("explain-tab-3").performClick()
        rule.onNodeWithTag("explain-back", useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        val scrolled = scrollY()
        assertTrue(scrolled > 0f)
        t += 0.1
        assertEquals(scrolled, scrollY(), 1f)
        rule.onNodeWithTag("explain-tab-2").performClick()
        assertEquals(0f, scrollY(), 1f)
    }

    // 只给展示层输入合成状态。不使用录音、系统语音、授权或课程服务。
    private val reminder = "觉得头晕、手麻，就停下来正常呼吸。"
    private val squat = CuesDto(
        breath = "吸气，下蹲约 2 秒 → 呼气，站起约 1 秒。难度阶梯里\"下放 3 秒\"那一级，吸气数满 3 秒；\"底部停 2 秒\"那一级，停住时自然呼吸；不憋气。",
        how = "双脚比肩略宽、脚尖外展，屁股向后下坐，膝盖顺着脚尖推出去，蹲到大腿与地面平行再站起",
        points = "膝盖和脚尖同一个方向；整只脚踩实；胸口朝前、背挺直",
        errors = "膝盖往里扣；脚跟离地；蹲得太浅",
        force = "脚跟发力站起",
    )
    private var explainAt by mutableStateOf(37.0)
    private var explainVoice by mutableStateOf("playing")

    private fun recordedPanel(landscape: Boolean, withMotion: Boolean = false) {
        setOrientation(landscape)
        val figure = if (withMotion) FigureFrame(
            clip = "squat", frame = 12.0, lottieProgress = 0.25f, note = "explain",
            perSide = false, itemIndex = 0, isAnimatedPreview = true,
        ) else null
        val raw = if (figure != null) {
            val clips = json.parseToJsonElement(testAssets.open("data/motions.json").bufferedReader().use { it.readText() })
                .jsonObject.getValue("clips").jsonObject
            mapOf(figure.clip to clips.getValue(figure.clip).jsonObject.getValue("lottie").toString())
        } else emptyMap()
        val item = CourseItemDto(name = "徒手深蹲", exercise = "squat", cues = squat, figure = figure?.clip)
        val course = CourseDto(
            blocks = listOf(CourseBlockDto(items = listOf(item))),
            coaching = CoachingDto(explain = ExplainDto(reminders = listOf(ReminderDto(at = "end", text = reminder)))),
        )
        val unexpected: () -> Unit = { error("翻栏不能触发课程控制") }
        safe {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.5f)) {
                val size = if (landscape) Modifier.size(640.dp, 320.dp) else Modifier.size(320.dp, 540.dp)
                Box(size.testTag("recorded-window")) {
                    val remaining = 50.0 - explainAt
                    val frame = LiveFrame(
                        mode = "explain", title = item.name, sub = "1 / 5 · 讲解", big = remaining.toInt().toString(),
                        small = "", over = "讲解", ring = remaining / 50, breath = null, phase = "", phaseSec = "",
                        next = "", nextItem = null, itemIndex = 0, stageIndex = 1, left = remaining,
                    )
                    val chrome = TrainingChrome(
                        listOf(0.5f), "01:20", explainVoice == "paused", true, false,
                        unexpected, unexpected, unexpected, unexpected,
                    )
                    ExplainPanel(frame, course, 0, explainAt, 50, figure, raw, chrome, voiceState = explainVoice)
                }
            }
        }
        if (withMotion) rule.waitUntil(8_000) { stateDesc("workout-motion-lottie")?.startsWith("动图已载入 squat ") == true }
        val tags = listOf("explain-tabs", "explain-content", "explain-error-title", "explain-timer", "explain-reminder") + controls +
            (if (landscape) listOf("workout-left", "workout-end") else listOf("training-header", "workout-segments")) +
            if (landscape || withMotion) listOf("workout-motion") else emptyList()
        val name = if (landscape) "离线讲解大字横屏" else if (withMotion) "离线讲解大字竖屏动图" else "离线讲解大字竖屏"
        assertLayout(name, tags, "recorded-window")
        assertTextFits(reminder)
        assertTextFits("正在播放离线讲解")
        assertEquals("讲解 错误", stateDesc("explain-content"))
        assertTextFits("常见错误，请避免")
        assertTextFits(squat.errors)
        rule.onNode(hasContentDescription("常见错误，请避免\n${squat.errors}"), useUnmergedTree = true).assertIsDisplayed()
    }

    @Test
    fun recordedErrorsKeepWarningWhileScrollingBesideMotion() {
        recordedPanel(landscape = false, withMotion = true)
        assertTrue(bounds("workout-motion").right <= bounds("explain-content").left)
        rule.onNodeWithText("动作示范 · 循环演示").assertIsDisplayed()
        // 结束提醒已经开始，手动翻回错误栏并滚到最下方。
        explainAt = 43.0
        explainVoice = "waiting"
        assertTextFits("本段看文字，时间照留")
        assertEquals("当前结束提醒", stateDesc("explain-reminder"))
        rule.onNodeWithTag("explain-tab-3").performClick()
        val title = bounds("explain-error-title")
        rule.onNodeWithTag("explain-back", useUnmergedTree = true).performScrollTo().assertIsDisplayed()
        val scroll = rule.onNodeWithTag("explain-content", useUnmergedTree = true).fetchSemanticsNode()
            .config[SemanticsProperties.VerticalScrollAxisRange]
        assertTrue("窄屏确实滚动过错误正文", scroll.value() > 0f)
        assertEquals(title, bounds("explain-error-title"))
        assertTextFits("常见错误，请避免")
        assertTextFits(reminder)
        rule.onNodeWithTag("workout-motion-lottie").assertIsDisplayed()
    }

    @Test
    fun recordedExplanationKeepsReminderDuringPeekAndTail() {
        recordedPanel(landscape = false)
        rule.onNodeWithTag("explain-tab-1").performClick()
        assertEquals("讲解 做法", stateDesc("explain-content"))
        assertEquals("结束提醒", stateDesc("explain-reminder"))
        explainAt = 43.0
        assertEquals("讲解 做法", stateDesc("explain-content"))
        assertEquals("当前结束提醒", stateDesc("explain-reminder"))
        assertTextFits("正在播放结束提醒")
        rule.onNodeWithTag("explain-back", useUnmergedTree = true).performScrollTo().performClick()
        assertTextFits(reminder)
        assertEquals("讲解 发力", stateDesc("explain-content"))
        explainAt = 49.0
        assertTextFits("讲解末尾留白")
        rule.onNodeWithText("讲解已播完").assertDoesNotExist()
        explainVoice = "finished"
        assertTextFits("讲解已播完")
        assertTextFits("还剩 1 秒")
        assertTextFits(reminder)
    }

    @Test
    fun recordedExplanationKeepsConditionsAndUsesActualVoiceState() {
        recordedPanel(landscape = true)
        explainAt = 0.0
        rule.onNodeWithText("本次 · 标准版", substring = true).assertIsDisplayed()
        explainAt = 6.0
        explainVoice = "waiting"
        assertTextFits("先看文字，等下一句完整讲解")
        rule.onNodeWithText("其他级别说明", substring = true).assertIsDisplayed()
        rule.onNodeWithText("不憋气。").performScrollTo().assertIsDisplayed()
        assertTextFits(reminder)
        explainAt = 37.0
        explainVoice = "paused"
        assertTextFits("讲解已暂停")
        explainVoice = "revoked"
        assertTextFits("录音已撤回，本段看文字")
        assertEquals("讲解 错误", stateDesc("explain-content"))
        explainVoice = "text"
        assertTextFits("本段看文字，时间照留")
        assertEquals("讲解 错误", stateDesc("explain-content"))
        explainVoice = "systemText"
        assertTextFits("本段看文字，时间照留")
        assertEquals("讲解 要点", stateDesc("explain-content"))
    }

    // ---------- 今天页：一天拆成几部分 ----------

    private fun envelope(f: Fixture, part: Int, fall: Boolean = false): String {
        val course = buildJsonObject {
            for ((k, v) in f.courseJson) if (k != "coaching") put(k, v)
            put("id", "c$part")
            put("coaching", buildJsonObject {
                for ((k, v) in f.courseJson["coaching"]!!.jsonObject) if (k != "part") put(k, v)
                put("part", buildJsonObject { put("n", part); put("of", 2) })
            })
        }
        return buildJsonObject {
            put("schema", "yangxia.delivery/1")
            put("course", course)
            put("follow", kotlinx.serialization.json.JsonArray(emptyList()))
            put("notes", kotlinx.serialization.json.JsonArray(emptyList()))
            put("minutes", if (part == 1) 18 else 21)
            // 练前确认（65 岁以上的摔倒一问）：每一部分开练前都问
            if (fall) put("checks", kotlinx.serialization.json.JsonArray(listOf(buildJsonObject { put("kind","readiness") },buildJsonObject {
                put("kind", "fall"); put("ask", "上次练完以后，有没有摔倒、差点摔倒、头晕"); put("stop", "今天先不跟练：告诉家人，先问医生。")
            })))
        }.toString()
    }

    @Test
    fun recoveryOffersOnlyConfirmedHalfAndMedicalReviewStillBlocks() {
        val profile = CachedProfileEntity("p","样例","a18","居家版",true,false,null,null,"t")
        val envelope = """{"course":{"id":"half","age":"a18","source":{"half":true}},"checks":[{"kind":"readiness"}]}"""
        val half = CachedCourseEntity("half","p","half","半量课",1,1,"A",true,"h",envelope,null,"active",null,"t",batchId="return")
        val yesterday = java.time.LocalDate.parse(blankDay().date).minusDays(1).toString()
        var state by mutableStateOf(blankDay().copy(recoveries=listOf(Recovery("ill",yesterday,"adult"))))
        var started = ""
        safe {
            TodayScreen(
                profiles=listOf(profile),activeProfile=profile,isMobileBound=true,courses=listOf(half),
                pendingSessions=emptyList(),clockSkewAlert=null,busy=false,error=null,message=null,
                onSelectProfile={},onRefresh={},onSyncPending={},onOpenSettings={},
                dayActions=fixtureActions("p","a18",state) { started=it.courseRecordId },
            )
        }
        rule.answerSafety()
        rule.onNodeWithTag("day-start").assertIsNotEnabled()
        rule.onNodeWithTag("day-recover-adult").performScrollTo().performClick()
        rule.onNodeWithTag("day-start").assertIsEnabled().performScrollTo().performClick()
        assertEquals("half", started)
        state = state.copy(medicalIds=listOf("medical"))
        rule.waitForIdle()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        rule.onNodeWithText("核对本次医生同意",substring=true).assertExists()
        rule.onNodeWithTag("day-recover-adult").assertDoesNotExist()
    }

    @Test
    fun olderPendingQuestionsRequireSeparateAnswersBeforeTodaysCheck() {
        val profile = CachedProfileEntity("p","样例","a18","居家版",true,false,null,null,"t")
        val state = blankDay().copy(pendingIds=listOf("old"),pendingDates=mapOf("old" to "2024-01-03"))
        val events = mutableListOf<DayEvent>()
        safe {
            val base = fixtureActions("p","a18",state)
            val actions = com.yangxia.app.ui.screens.DayActions(base.screen,base.rules,{ _,e -> events += e },{ _,_,_ -> },{ _,_ -> },{})
            TodayScreen(
                profiles=listOf(profile),activeProfile=profile,isMobileBound=true,courses=emptyList(),
                pendingSessions=emptyList(),clockSkewAlert=null,busy=false,error=null,message=null,
                onSelectProfile={},onRefresh={},onSyncPending={},onOpenSettings={},dayActions=actions,
            )
        }
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        rule.onNodeWithTag("prior-yes-ill").performScrollTo().performClick()
        assertEquals("2024-01-03",events.single().priorDate)
        assertEquals("old",events.single().priorId)
        assertEquals("adult",events.single().recovery)
        assertEquals(null,events.single().checkedIds)
        rule.onNodeWithTag("prior-done").assertIsNotEnabled()
        for (q in listOf("pain","calf","dizzy","chest")) rule.onNodeWithTag("prior-no-$q").performScrollTo().performClick()
        rule.onNodeWithTag("prior-done").assertIsEnabled().performScrollTo().performClick()
        assertEquals(listOf("old"),events.last().checkedIds)
    }

    @Test
    fun todayListsPartsInOrder() {
        val f = fixture()
        setOrientation(landscape = false)
        val week = f.plan.course.source.week
        val profile = CachedProfileEntity("p1", "小夏", "a18", "18-39岁-居家版", true, false, null, null, "2026-11-02T00:00:00Z",
            trainingSegment = 1, trainingWeek = week, trainingAttempt = 2, trainingAfterMax = false)
        val p1 = CachedCourseEntity("r1", "p1", "c1", "第 1 部分", 1, week, "A", false, "h", envelope(f, 1, fall = true), null, "active", null, "2026-11-02T00:00:00Z", part = 1, parts = 2, batchId = "batch")
        val p2 = CachedCourseEntity("r2", "p1", "c2", "第 2 部分", 1, week, "A", false, "h", envelope(f, 2, fall = true), null, "active", null, "2026-11-02T00:00:00Z", part = 2, parts = 2, batchId = "batch")
        var state by mutableStateOf(blankDay())
        var retryStartId by mutableStateOf<String?>(null)
        var list by mutableStateOf(listOf(p2, p1))
        var started = ""
        safe {
            TodayScreen(
                profiles = listOf(profile), activeProfile = profile, isMobileBound = true, courses = list,
                pendingSessions = emptyList(), clockSkewAlert = null, busy = false, error = null, message = null,
                onSelectProfile = {}, onRefresh = {}, onSyncPending = {}, onOpenSettings = {},
                dayActions = fixtureActions("p1","a18",state,retryStartId=retryStartId) { started = it.courseRecordId },
            )
        }
        rule.answerSafety()
        if (week == 1) rule.onNodeWithText("培训期 · 第 2 遍").assertExists()
        rule.onNodeWithTag("today-parts").assertExists()
        rule.onNodeWithText("一共约 39 分钟").assertExists()
        rule.onNodeWithText("练完第 1 部分再开").assertExists()
        shot("今天页按部分")
        rule.onNodeWithTag("day-start").assertIsEnabled().performScrollTo().performClick()
        assertEquals("r1",started)
        val first = Start("one","r1","batch","",false,1,2)
        state = state.copy(starts=listOf(first),completedStartIds=listOf("one"),closedStartIds=listOf("one"))
        rule.waitForIdle()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.onNodeWithTag("practice-next").performScrollTo().performClick()
        rule.answerSafety()
        rule.onNodeWithText("接着练第 2 部分").assertIsEnabled().performScrollTo().performClick()
        assertEquals("r2",started)
        state = state.copy(blocked=true,decision="今天不练",symptoms=Symptoms(pain=true))
        rule.waitForIdle()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        rule.onNodeWithText("已记下不适",substring=true).assertExists()
        shot("今天页停下")
        state = blankDay()
        list = listOf(p2)
        rule.waitForIdle()
        rule.answerSafety()
        rule.onNodeWithTag("today-parts-incomplete").assertExists()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        list = listOf(p1,p2)
        state = state.copy(starts=listOf(first,first.copy(id="two",courseRecordId="r2",part=2)),
            completedStartIds=listOf("one","two"),closedStartIds=listOf("one","two"))
        rule.waitForIdle()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.onNodeWithTag("day-report").assertIsEnabled()
        rule.onNodeWithText("今天的主课已记录",substring=true).assertExists()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        state = blankDay().copy(starts=listOf(first))
        retryStartId = null
        rule.waitForIdle()
        rule.onNodeWithText("今天这一部分已开练").assertExists()
        rule.onNodeWithTag("day-safe").assertDoesNotExist()
        rule.onNodeWithTag("day-report").assertIsEnabled()
        rule.onNodeWithTag("today-unclosed-start").assertExists()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        retryStartId = first.id
        rule.waitForIdle()
        rule.onNodeWithText("今天这一部分已开练").assertDoesNotExist()
        rule.answerSafety()
        rule.onNodeWithTag("day-start").assertIsEnabled()
    }

    @Test
    fun 上下台阶按本次陪护判断_无家人时跳过_其他不安全条件仍拦() {
        val family = "这次做 10 号上下台阶时，是不是有家人在旁边"
        val hint = "10 号上下台阶照成品做。每次都要家人在旁边，没有或没确认就不做这一项。"
        val other = "另一项练前条件是否满足"
        // 陪同照核心库发来的格式。另放一项按档案排的条件，检验两种“不是”不会混用。
        val envelope = """{
            "course":{"id":"c","age":"a65","source":{"phase":"稳定"},"coaching":{"seniorGuide":{"soloAllowed":false}}},
            "follow":[{"name":"上下台阶","reason":"没有家人在旁边就不做上下台阶。"}],
            "checks":[{"kind":"readiness"},
                {"kind":"condition","condition":"本次上下台阶陪同","ask":"$family","recorded":null,"conservative":false,"hint":"$hint"},
                {"kind":"condition","condition":"另一项","ask":"$other","recorded":true,"conservative":false,"stop":"条件变了，要重新发课。"}
            ]
        }"""
        val profile = CachedProfileEntity("p", "夏老", "a65", "椅子辅助版", true, false, null, null, "t")
        val course = CachedCourseEntity("r", "p", "c", "课", 2, 1, "A", false, "h", envelope, null, "active", null, "t", batchId="batch")
        var today by mutableStateOf(true)
        var starts = 0
        safe {
            if (today) TodayScreen(
                profiles = listOf(profile), activeProfile = profile, isMobileBound = true, courses = listOf(course),
                pendingSessions = emptyList(), clockSkewAlert = null, busy = false, error = null, message = null,
                onSelectProfile = {}, onRefresh = {}, onSyncPending = {}, onOpenSettings = {},
                dayActions = fixtureActions("p","a65", remember { blankDay().copy(familyRequired=false) }) { starts++; today = false },
            )
        }
        fun answer(question: String, label: String) =
            rule.onNode(hasText(label) and hasAnyAncestor(hasContentDescription(question)))
        val start = rule.onNodeWithTag("day-start")
        rule.onNodeWithTag("day-fall").assertExists()
        rule.answerSafety()
        answer(other, "是").performScrollTo().performClick()
        start.assertIsNotEnabled()
        rule.onNodeWithTag("senior-other").performScrollTo().performClick()
        rule.onNodeWithText("这次没有家人全程在旁，跳过上下台阶。").performScrollTo().assertExists()
        rule.onNodeWithText("档案记的是：没确认", substring = true).assertDoesNotExist()
        rule.onNodeWithText("不在跟练里").assertExists()
        start.assertIsEnabled()
        shot("上下台阶-这次没有家人陪同")

        answer(other, "不是").performScrollTo().performClick()
        start.assertIsNotEnabled()
        rule.onNodeWithText("条件变了，要重新发课。").assertExists()
        answer(other, "是").performScrollTo().performClick()
        start.assertIsEnabled().performScrollTo().performClick()
        rule.onNodeWithTag("today-checks").assertDoesNotExist()
        assertEquals(1, starts)

        // 离开再进同一节课，既不能沿用“没有陪同”，也不能沿用“有陪同”。
        fun reopen() {
            rule.runOnIdle { today = true }
            rule.answerSafety()
            answer(other, "是").performScrollTo().performClick()
            rule.onNodeWithTag("senior-other").assertIsNotSelected()
            rule.onNodeWithTag("senior-accompanied").assertIsNotSelected()
            start.assertIsNotEnabled()
        }
        reopen()
        rule.onNodeWithTag("senior-accompanied").performScrollTo().performClick()
        rule.onNodeWithText("做上下台阶时须家人一直在旁。").assertExists()
        start.assertIsEnabled().performScrollTo().performClick()
        rule.onNodeWithTag("today-checks").assertDoesNotExist()
        assertEquals(2, starts)
        reopen()
    }

    // ---------- 练完一部分：接着练、先答练前确认、提前结束、有不适 ----------

    @Test
    fun summaryPartStates() {
        val f = fixture()
        setOrientation(landscape = false)
        val part1 = f.plan.course.copy(coaching = f.plan.course.coaching?.copy(part = com.yangxia.app.player.PartDto(n = 1, of = 2)))
        var early by mutableStateOf(false)
        safe {
            com.yangxia.app.ui.screens.SummaryScreen(
                profileCode = "小夏", course = part1, initialSetsDone = part1.plannedPerItem().map { it.first }, busy = false, elapsedSec = 600.0,
                onSubmit = { _, _, _, _ -> }, onDiscard = {}, nextPartMinutes = 21, onSubmitAndContinue = { _, _, _, _ -> },
                endedEarly = early, nextPartAsks = true,
            )
        }
        rule.waitForIdle()
        rule.onNodeWithText("第 1／2 部分播放结束").assertExists()
        rule.onNodeWithText("正好").performScrollTo().assertIsDisplayed().performClick()
        rule.waitForIdle()
        rule.onNodeWithText("保存，核对第 2 部分").assertExists()
        rule.onNodeWithText("约 21 分钟 · 重新自查和热身").assertExists()
        rule.onNodeWithText("保存，今天晚点再练").assertExists()
        shot("练完第1部分")
        // 点了"结束"没播完：不算练完，不给接着练
        early = true
        rule.waitForIdle()
        rule.onNodeWithText("第 1 部分提前结束了").assertExists()
        rule.onNodeWithTag("summary-early", useUnmergedTree = true).assertExists()
        assertTrue("提前结束不给接着练", rule.onAllNodes(androidx.compose.ui.test.hasTestTag("summary-continue")).fetchSemanticsNodes().isEmpty())
        shot("第1部分提前结束")
        // 有不适：只给保存和停练提示
        early = false
        rule.waitForIdle()
        rule.onNodeWithText("头晕").performScrollTo().assertIsDisplayed().performClick()
        rule.waitForIdle()
        rule.onNodeWithText("保存记录，今天停练").assertExists()
        assertTrue("有不适不给接着练", rule.onAllNodes(androidx.compose.ui.test.hasTestTag("summary-continue")).fetchSemanticsNodes().isEmpty())
    }

    // ---------- Room 1 → 2 → 3 → 4：不丢没传上的练习记录 ----------

    @Test
    fun roomMigrationKeepsPendingSessions() {
        val name = "migration-check-${System.nanoTime()}.db"
        appContext.deleteDatabase(name)
        val file = appContext.getDatabasePath(name).apply { parentFile?.mkdirs() }
        // 照版本 1 的 Room 建表语句建一个旧库，放一条没传上的练习记录、一节缓存的课、一份档案
        SQLiteDatabase.openOrCreateDatabase(file, null).use { db ->
            db.execSQL("CREATE TABLE IF NOT EXISTS `cached_profiles` (`profileId` TEXT NOT NULL, `code` TEXT NOT NULL, `age` TEXT NOT NULL, `product` TEXT NOT NULL, `supportedForWorkout` INTEGER NOT NULL, `hasConflict` INTEGER NOT NULL, `conflictMessage` TEXT, `playbackJson` TEXT, `updatedAt` TEXT NOT NULL, PRIMARY KEY(`profileId`))")
            db.execSQL("CREATE TABLE IF NOT EXISTS `cached_courses` (`courseRecordId` TEXT NOT NULL, `profileId` TEXT NOT NULL, `courseId` TEXT NOT NULL, `courseName` TEXT NOT NULL, `segment` INTEGER NOT NULL, `week` INTEGER NOT NULL, `day` TEXT NOT NULL, `half` INTEGER NOT NULL, `snapshotHash` TEXT NOT NULL, `envelopeJson` TEXT NOT NULL, `precomputedPlanJson` TEXT, `status` TEXT NOT NULL, `invalidatedReason` TEXT, `updatedAt` TEXT NOT NULL, PRIMARY KEY(`courseRecordId`))")
            db.execSQL("CREATE TABLE IF NOT EXISTS `cached_motions` (`clipId` TEXT NOT NULL, `hash` TEXT NOT NULL, `jsonContent` TEXT NOT NULL, `lastUsedAt` INTEGER NOT NULL, PRIMARY KEY(`clipId`))")
            db.execSQL("CREATE TABLE IF NOT EXISTS `pending_sessions` (`idempotencyKey` TEXT NOT NULL, `profileId` TEXT NOT NULL, `courseRecordId` TEXT, `courseId` TEXT NOT NULL, `courseSnapshotHash` TEXT, `startedAt` TEXT NOT NULL, `sessionJson` TEXT NOT NULL, `lastErrorCode` TEXT, `lastErrorMessage` TEXT, `retryCount` INTEGER NOT NULL, `createdAt` INTEGER NOT NULL, PRIMARY KEY(`idempotencyKey`))")
            db.execSQL("CREATE TABLE IF NOT EXISTS room_master_table (id INTEGER PRIMARY KEY,identity_hash TEXT)")
            db.execSQL("INSERT OR REPLACE INTO room_master_table (id,identity_hash) VALUES(42, 'c1a40d764262c7cb97ac49d8ff13b12f')")
            db.execSQL("INSERT INTO cached_profiles VALUES ('p1','小夏','a18','18-39岁-居家版',1,0,NULL,NULL,'2026-11-02T00:00:00Z')")
            db.execSQL("INSERT INTO cached_courses VALUES ('r1','p1','c1','第 1 周 A 日',1,1,'A',0,'h','{}',NULL,'active',NULL,'2026-11-02T00:00:00Z')")
            db.execSQL("INSERT INTO pending_sessions VALUES ('k1','p1','r1','c1','h','2026-11-02T01:00:00Z','{\"schema\":\"yangxia.session/1\"}',NULL,NULL,0,1)")
            db.version = 1
        }
        val room = YangXiaDatabase.build(appContext, name)
        try {
            runBlocking {
                val pending = room.pendingSessionDao().listAll()
                assertEquals("没传上的练习记录一条不少", listOf("k1"), pending.map { it.idempotencyKey })
                val c = room.courseDao().getByRecordId("r1")
                assertEquals("旧课不能绕过新版自查", null, c)
                assertEquals(null, room.dayDao().cache("p1"))
                assertEquals(null, pending.single().startEventId)
                val p = room.profileDao().getById("p1")
                assertNotNull(p)
                assertEquals(null, p!!.trainingAttempt)
                assertFalse(p.trainingAfterMax)
            }
            assertEquals(5, room.openHelper.readableDatabase.version)
        } finally {
            room.close()
            appContext.deleteDatabase(name)
        }
    }

    // ---------- 本机中文语音真能念讲解（没有中文语音的手机跳过） ----------

    @Test
    fun narrationSpeaksWithSystemChineseVoice() {
        val engine = AndroidAudioEngine(appContext, enableTts = true)
        try {
            val deadline = System.currentTimeMillis() + 8_000
            while (!engine.ttsChineseAvailable && System.currentTimeMillis() < deadline) Thread.sleep(100)
            Log.i("TrainingUi", "${android.os.Build.MODEL} 系统中文语音：${engine.ttsChineseAvailable}")
            assumeTrue("这台手机没有系统中文语音（讲解只显示）", engine.ttsChineseAvailable)
            assertTrue("念讲解原文", engine.speakNarration("屁股先往后找椅子。", 20))
            assertTrue(engine.narrating)
            // 念原文的时候，短口令改走离线音频，不打断原文
            engine.speak(text = "吸", tokens = listOf("吸"), bpm = 60, volumePct = 20, forceOffline = false)
            assertTrue("短口令没把原文打断", engine.narrating)
            val done = System.currentTimeMillis() + 10_000
            while (engine.narrating && System.currentTimeMillis() < done) Thread.sleep(100)
            assertFalse("原文念完了", engine.narrating)
        } finally {
            engine.close()
        }
    }
}
