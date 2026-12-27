package com.yangxia.app

import androidx.compose.ui.test.performScrollTo

import androidx.compose.ui.test.swipeUp
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.Composable
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableDoubleStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.text.TextLayoutResult
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.player.MotionClipMetaDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.service.RelaxTimerService
import com.yangxia.app.ui.screens.RelaxTimerCard
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.ui.screens.SummaryScreen
import com.yangxia.app.ui.screens.TodayScreen
import com.yangxia.app.ui.screens.WorkoutScreen
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

// Compose 的语义树会按父约束重排段落。短文本可能段落占满整行，实际字形只占一部分。
// 检查每行真实边界、最后一个字符与省略号，同时拦住换行裁切和只显示部分按钮文案。
internal fun TextLayoutResult.assertFullText() {
    val value = layoutInput.text.text
    assertFalse("文字高度不足或超过行数：$value", didOverflowHeight)
    assertEquals("文字末尾被裁切：$value", value.length, getLineEnd(lineCount - 1))
    for (line in 0 until lineCount) {
        assertFalse("文字被省略：$value", isLineEllipsized(line))
        assertTrue("文字超出布局：$value", getLineLeft(line) >= -1f && getLineRight(line) <= size.width + 1f &&
            getLineBottom(line) <= size.height + 1f)
    }
}

/**
 * 小米 6 真机界面核对（不靠截图认）：在真机的实际窗口里渲染今天、跟练（竖屏、横屏）、练完三页，
 * 按语义树里各元素的实际位置核对——都在屏幕里、互不重叠、常驻声明不被截断且 16sp 以上；
 * 动作示意动图核对"已载入"状态，并比较两个时刻画出来的像素确实不一样（动图在动）。
 * 测得的窗口尺寸、各元素位置打到 logcat（标签 Mi6Ui）。
 */
@RunWith(AndroidJUnit4::class)
class Mi6UiLayoutTest {

    @get:Rule
    val rule = createAndroidComposeRule<ComponentActivity>()

    private val json = Json { ignoreUnknownKeys = true }
    private val testAssets = InstrumentationRegistry.getInstrumentation().context.assets
    private val appContext = InstrumentationRegistry.getInstrumentation().targetContext

    @After
    fun restoreOrientation() {
        rule.activityRule.scenario.onActivity { it.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED }
    }

    // ---------- 样例：带动作示意动图的黄金课程，用真机上的 QuickJS 排时间轴 ----------

    private class Fixture(val plan: PlayerPlanResultDto, val rawMap: Map<String, String>, val metaMap: Map<String, MotionClipMetaDto>)

    private fun fixture(): Fixture = runBlocking {
        val golden = json.parseToJsonElement(testAssets.open("golden-player.json").bufferedReader().use { it.readText() }).jsonObject
        val case = golden["cases"]!!.jsonArray.map { it.jsonObject }.first { it["id"]!!.jsonPrimitive.content == "motions-wrap-hold-loop-perside" }
        val provider = QuickJsTimelineProvider({ appContext.assets.open("player-runtime.js").bufferedReader().use { it.readText() } })
        val plan = try {
            provider.buildPlayerPlan(case["course"]!!.toString(), case["devicePrefs"]?.toString() ?: "{}", case["userPatch"]?.toString())
        } finally {
            provider.close()
        }
        val clips = json.parseToJsonElement(testAssets.open("data/motions.json").bufferedReader().use { it.readText() }).jsonObject["clips"]!!.jsonObject
        val raw = mutableMapOf<String, String>()
        val meta = mutableMapOf<String, MotionClipMetaDto>()
        // 和 YangXiaRepository.loadMotionClips 同一种拆法
        for ((id, el) in clips) {
            val obj = el.jsonObject
            val lottie = obj["lottie"]!!.jsonObject
            raw[id] = lottie.toString()
            meta[id] = MotionClipMetaDto(
                exercises = obj["exercises"]?.jsonArray?.map { it.jsonPrimitive.content } ?: emptyList(),
                frames = obj["frames"]?.jsonPrimitive?.intOrNull ?: 24,
                dur = obj["dur"]?.jsonPrimitive?.doubleOrNull ?: 2.0,
                w = obj["w"]?.jsonPrimitive?.intOrNull ?: 200,
                h = obj["h"]?.jsonPrimitive?.intOrNull ?: 200,
                phases = obj["phases"]?.jsonObject?.mapValues { (_, v) -> v.jsonArray.mapNotNull { it.jsonPrimitive.doubleOrNull } },
                hold = obj["hold"]?.jsonPrimitive?.doubleOrNull,
                loop = obj["loop"]?.jsonPrimitive?.booleanOrNull ?: false,
                lottieIp = lottie["ip"]?.jsonPrimitive?.doubleOrNull ?: 0.0,
                lottieOp = lottie["op"]?.jsonPrimitive?.doubleOrNull,
            )
        }
        Fixture(plan, raw, meta)
    }

    /** 时间轴上有动图、在做动作的两个时刻（动图进度相差够大）。 */
    private fun motionTimes(f: Fixture): Pair<Double, Double> {
        val tl = f.plan.timeline
        val samples = (0 until (tl.totalDuration * 10).toInt()).map { it / 10.0 }
            .mapNotNull { t -> LiveViewMath.motionAt(tl, f.plan.course, f.metaMap, t)?.let { t to it } }
            .filter { (_, m) -> m.note == "doing" }
        assertTrue("样例课程里要有在做动作、带动图的时刻", samples.isNotEmpty())
        val (t1, m1) = samples.first()
        val t2 = samples.first { (_, m) -> m.clip == m1.clip && kotlin.math.abs(m.lottieProgress - m1.lottieProgress) > 0.2f }.first
        return t1 to t2
    }

    private fun workoutState(f: Fixture, t: Double) = WorkoutSessionState(
        status = WorkoutPhaseStatus.PLAYING,
        profileCode = "小夏",
        course = f.plan.course,
        plan = f.plan,
        elapsedSec = t,
    )

    // ---------- 位置核对 ----------

    private fun bounds(tag: String): Rect = rule.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode().boundsInRoot

    /** 和 MainActivity 一样：内容放在避开状态栏、导航栏的安全区里。 */
    private fun safe(content: @Composable () -> Unit) {
        rule.setContent { YangXiaTheme { Box(Modifier.fillMaxSize().safeDrawingPadding().testTag("safe-area")) { content() } } }
    }

    private fun rootRect(): Rect = rule.onNodeWithTag("safe-area").fetchSemanticsNode().boundsInRoot

    private fun dp(px: Float) = px / appContext.resources.displayMetrics.density

    private fun describe(name: String, r: Rect) = "$name=[${dp(r.left).toInt()},${dp(r.top).toInt()} ${dp(r.width).toInt()}×${dp(r.height).toInt()}dp]"

    private fun assertLayout(screen: String, tags: List<String>, area: String = "safe-area") {
        val root = bounds(area)
        val window = rule.onRoot().fetchSemanticsNode().boundsInRoot
        val rects = tags.associateWith { bounds(it) }
        Log.i("Mi6Ui", "$screen 窗口 ${dp(window.width).toInt()}×${dp(window.height).toInt()}dp、可用 ${describe("安全区", root)}；" + rects.entries.joinToString("；") { describe(it.key, it.value) })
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

    private fun textLayout(tag: String): TextLayoutResult {
        val node = rule.onNodeWithTag(tag, useUnmergedTree = true).fetchSemanticsNode()
        val out = mutableListOf<TextLayoutResult>()
        node.config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(out)
        assertTrue("$tag 取不到文字排版", out.isNotEmpty())
        return out.first()
    }

    private fun assertSafetyNote(screen: String) {
        val layout = textLayout("workout-safety")
        val text = layout.layoutInput.text.text
        assertEquals("$screen：常驻声明全文", "未经专业审核，不是医学建议，不能替代医生的判断。疼、头晕、胸闷马上停下。突发胸痛、胸闷等急症，在中国大陆立即拨打 120。", text)
        assertFalse("$screen：常驻声明被截断", layout.hasVisualOverflow)
        assertFalse("$screen：常驻声明有省略号", (0 until layout.lineCount).any { layout.isLineEllipsized(it) })
        assertTrue("$screen：常驻声明字号 ${layout.layoutInput.style.fontSize}", layout.layoutInput.style.fontSize.value >= 16f)
        Log.i("Mi6Ui", "$screen 常驻声明 ${layout.lineCount} 行、${layout.layoutInput.style.fontSize}")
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

    private val workoutTags = listOf(
        "workout-title", "workout-left", "workout-end", "workout-segments", "workout-motion", "workout-ring",
        "workout-phase", "workout-pause", "workout-stage-上一段", "workout-stage-下一段", "workout-safety",
    )

    // ---------- 跟练：竖屏、横屏 ----------

    @Test
    fun workoutPortraitFitsMi6() {
        val f = fixture()
        setOrientation(landscape = false)
        val (t1, _) = motionTimes(f)
        var pauses = 0
        safe { WorkoutScreen(workoutState(f, t1), f.rawMap, f.metaMap, { pauses++ }, {}, {}, {}) }
        rule.waitForIdle()
        assertLayout("跟练竖屏", workoutTags + "workout-next-card")
        assertSafetyNote("跟练竖屏")
        rule.onNodeWithTag("workout-pause").performClick()
        assertEquals(1, pauses)
    }

    @Test
    fun workoutLandscapeFitsMi6() {
        val f = fixture()
        setOrientation(landscape = true)
        val (t1, _) = motionTimes(f)
        safe { WorkoutScreen(workoutState(f, t1), f.rawMap, f.metaMap, {}, {}, {}, {}) }
        rule.waitForIdle()
        val root = rootRect()
        assertTrue("横屏：窗口要宽大于高", root.width > root.height)
        assertLayout("跟练横屏", workoutTags + "workout-next-card")
        assertSafetyNote("跟练横屏")
        // 横屏三栏：示意图在左、次数在中、按钮在右
        val motion = bounds("workout-motion")
        val ring = bounds("workout-ring")
        val pause = bounds("workout-pause")
        assertTrue("横屏：示意图在次数左边", motion.right <= ring.left)
        assertTrue("横屏：暂停在次数右边", pause.left >= ring.right)
    }

    @Test
    fun landscapeAtLargeFontShowsFullControlsAndPhase() {
        val f = fixture()
        setOrientation(true)
        var t by mutableDoubleStateOf(motionTimes(f).first)
        safe {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1.5f)) {
                Box(Modifier.size(640.dp, 320.dp).testTag("wide-area")) {
                    WorkoutScreen(workoutState(f, t), f.rawMap, f.metaMap, {}, {}, {}, {})
                }
            }
        }
        assertLayout("大字横屏跟练", workoutTags, "wide-area")
        assertSafetyNote("大字横屏跟练")
        for (tag in listOf("workout-stage-上一段", "workout-stage-下一段", "workout-pause")) {
            assertTrue("$tag 大字横屏按钮高度不足", dp(bounds(tag).height) >= 48f)
        }
        for (tag in listOf("workout-count", "workout-phase-label", "workout-phase-seconds")) {
            textLayout(tag).assertFullText()
        }
        rule.runOnIdle {
            t = f.plan.timeline.motion.first { it.kind == "preview" && it.note == "next-item" && it.itemIndex == 1 }.start + 0.3
        }
        rule.onNodeWithTag("workout-motion-lottie").assertIsDisplayed()
        assertTrue("换项标题和急救提示不能挤掉大字横屏动图", dp(bounds("workout-motion-lottie").height) >= 48f)
        assertSafetyNote("大字横屏换项")
        textLayout("workout-preview-caption").assertFullText()
        val title = textLayout("workout-next-name")
        assertEquals("平板支撑", title.layoutInput.text.text)
        title.assertFullText()
        rule.onNodeWithTag("workout-end").performClick()
        rule.onNodeWithText("确认结束").assertIsDisplayed()
    }

    @Test
    fun shortWindowKeepsCounterBreathAndControls() {
        val f = fixture()
        setOrientation(false)
        val (t, _) = motionTimes(f)
        var pauses = 0
        safe {
            Box(Modifier.size(320.dp, 420.dp).testTag("short-area")) {
                WorkoutScreen(workoutState(f, t), f.rawMap, f.metaMap, { pauses++ }, {}, {}, {})
            }
        }
        assertLayout("小窗口跟练", workoutTags, "short-area")
        val ring = bounds("workout-ring")
        assertEquals(ring.width, ring.height, 1f)
        assertTrue(dp(ring.width) >= 80f)
        for (tag in listOf("workout-count", "workout-phase-label", "workout-phase-seconds")) {
            textLayout(tag).assertFullText()
        }
        assertSafetyNote("小窗口跟练")
        rule.onNodeWithTag("workout-pause").performClick()
        assertEquals(1, pauses)
    }

    @Test
    fun restPreviewDistinguishesCachedPoseAndMissingPerSideFigure() {
        val f = fixture()
        setOrientation(false)
        val tl = f.plan.timeline
        val preview = tl.motion.first { it.kind == "preview" && it.note == "next-set" }
        val old = f.plan.copy(timeline = tl.copy(motion = tl.motion.map {
            if (it == preview) it.copy(kind = "pose", pose = "start") else it
        }))
        var plan by androidx.compose.runtime.mutableStateOf(old)
        var elapsed by mutableDoubleStateOf(preview.start + 0.3)
        safe {
            Box(Modifier.size(320.dp, 420.dp).testTag("short-area")) {
                WorkoutScreen(workoutState(f, elapsed).copy(plan = plan), f.rawMap, f.metaMap, {}, {}, {}, {})
            }
        }
        rule.onNodeWithText("准备起姿").assertIsDisplayed()
        rule.runOnIdle { plan = f.plan }
        rule.onNodeWithText("提前动画示范").assertIsDisplayed()
        rule.runOnIdle {
            elapsed = tl.motion.first { it.kind == "preview" && it.note == "next-item" && it.itemIndex == 2 }.start + 0.3
        }
        rule.onNodeWithText("下一个动作").assertIsDisplayed()
        rule.onNodeWithText("每侧 6 秒").assertIsDisplayed()
        assertLayout("小窗口换项", workoutTags, "short-area")
        textLayout("workout-next-detail").assertFullText()
        assertSafetyNote("小窗口换项")
        rule.runOnIdle {
            elapsed = tl.events.first { it.state == "rest" && it.itemIndex == 1 && it.view.count == 3 }.time + 0.1
        }
        val countdown = textLayout("workout-count")
        assertEquals("3", countdown.layoutInput.text.text)
        countdown.assertFullText()
    }

    @Test
    fun restCardShowsSideDoseAndFallsBackOnBrokenAnimation() {
        val f = fixture()
        setOrientation(false)
        val t = f.plan.timeline.motion.first { it.kind == "preview" && it.itemIndex == 2 }.start + 0.3
        val item = f.plan.course.allItems()[2]
        val clip = checkNotNull(item.figure)
        // 样例这项原本缺图。只为渲染测试提供占位资源，不改课程、处方或时间轴。
        val meta = mapOf(clip to f.metaMap.getValue("plank").copy(exercises = listOf(item.exercise)))
        var raw by androidx.compose.runtime.mutableStateOf(f.rawMap.getValue("plank"))
        safe {
            WorkoutScreen(workoutState(f, t), mapOf(clip to raw), meta, {}, {}, {}, {})
        }
        rule.waitUntil(5_000) {
            rule.onNodeWithTag("workout-motion-lottie").fetchSemanticsNode()
                .config[SemanticsProperties.StateDescription].startsWith("动图已载入")
        }
        val caption = textLayout("workout-preview-caption")
        assertEquals("静态保持 · 示意一侧 · 每侧 6 秒", caption.layoutInput.text.text)
        caption.assertFullText()
        rule.runOnIdle { raw = """{"layers":"broken"}""" }
        rule.waitUntil(5_000) { rule.onAllNodesWithTag("workout-next-detail").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag("workout-motion-lottie").assertDoesNotExist()
        rule.onNodeWithText("每侧 6 秒 · 示意图未载入").assertIsDisplayed()
        textLayout("workout-next-detail").assertFullText()
    }

    @Test
    fun narrowRelaxTimerWrapsWithoutSplittingStopLabel() {
        setOrientation(false)
        var scale by mutableFloatStateOf(1.5f)
        var stops = 0
        safe {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, scale)) {
                // 今天页两边各 18dp，放松面板再各留 16dp。
                Box(Modifier.size(320.dp, 480.dp).padding(horizontal = 34.dp)) {
                    RelaxTimerCard(RelaxTimerService.Timer(36, "吸气", false, false, 60)) { stops++ }
                }
            }
        }
        for (fontScale in listOf(1.5f, 2f)) {
            rule.runOnIdle { scale = fontScale }
            assertLayout("放松计时", listOf("relax-time", "relax-phase", "relax-stop"))
            for (tag in listOf("relax-time", "relax-stop-label")) {
                val text = textLayout(tag)
                assertEquals("$tag 应整行显示", 1, text.lineCount)
                text.assertFullText()
            }
            rule.onNodeWithTag("relax-stop").performClick()
        }
        assertEquals(2, stops)
    }

    // ---------- 动作示意动图：载入、在动 ----------

    @Test
    fun motionLottieLoadsAndAnimatesOnMi6() {
        val f = fixture()
        setOrientation(landscape = false)
        val (t1, t2) = motionTimes(f)
        var elapsed by mutableDoubleStateOf(t1)
        safe { WorkoutScreen(workoutState(f, elapsed), f.rawMap, f.metaMap, {}, {}, {}, {}) }
        rule.waitUntil(10_000) {
            rule.onNodeWithTag("workout-motion-lottie", useUnmergedTree = true).fetchSemanticsNode()
                .config.getOrNull(SemanticsProperties.StateDescription)?.startsWith("动图已载入") == true
        }
        val state1 = rule.onNodeWithTag("workout-motion-lottie", useUnmergedTree = true).fetchSemanticsNode().config[SemanticsProperties.StateDescription]
        val img1 = rule.onNodeWithTag("workout-motion-lottie", useUnmergedTree = true).captureToImage().asAndroidBitmap()
        elapsed = t2
        rule.waitForIdle()
        val state2 = rule.onNodeWithTag("workout-motion-lottie", useUnmergedTree = true).fetchSemanticsNode().config[SemanticsProperties.StateDescription]
        val img2 = rule.onNodeWithTag("workout-motion-lottie", useUnmergedTree = true).captureToImage().asAndroidBitmap()
        Log.i("Mi6Ui", "动图 t=$t1 → $state1；t=$t2 → $state2；画面 ${img1.width}×${img1.height}px")
        assertTrue("动图画出了东西（不是一片底色）", distinctColors(img1) > 2)
        val changed = changedPixelRatio(img1, img2)
        Log.i("Mi6Ui", "两个时刻画面变化的像素占 ${"%.1f".format(changed * 100)}%")
        assertTrue("两个时刻的动图画面要不一样（实际变化 ${"%.2f".format(changed * 100)}%）", changed > 0.005)
    }

    private fun distinctColors(b: Bitmap): Int {
        val set = HashSet<Int>()
        for (y in 0 until b.height step 4) for (x in 0 until b.width step 4) set.add(b.getPixel(x, y))
        return set.size
    }

    private fun changedPixelRatio(a: Bitmap, b: Bitmap): Double {
        assertEquals(a.width, b.width)
        assertEquals(a.height, b.height)
        var changed = 0
        var total = 0
        for (y in 0 until a.height step 2) for (x in 0 until a.width step 2) {
            total++
            if (a.getPixel(x, y) != b.getPixel(x, y)) changed++
        }
        return changed.toDouble() / total
    }

    /** 像用户一样把可滚动的那一页一直往上滑，滑到底。 */
    private fun scrollToEnd() {
        repeat(12) { rule.onNode(hasScrollAction()).performTouchInput { swipeUp() } }
        rule.waitForIdle()
    }

    // ---------- 今天：练前确认、底部开始按钮不压内容 ----------

    private val seniorEnvelope = """
        {"schema":"yangxia.delivery/1","declaration":"未经专业审核，不是医学建议，不能替代医生的判断",
         "course":{"id":"a65-w1-A","name":"第 1 周 · A 日","age":"a65",
          "source":{"product":"65岁以上-椅子辅助版","week":1,"day":"A","segment":1,"phase":"起始"},
          "coaching":{"seniorGuide":{"soloAllowed":false},"manualStand":{"exercise":"a65-01-sit-to-stand","name":"坐站起","sets":1,"reps":8,"rest":60,"down":2,"quote":["测试原文"],"cues":{"how":"测试做法","breath":"站直后照常换一口气"}}},
          "blocks":[{"kind":"sets","items":[
           {"exercise":"a65-calf","name":"扶椅踮脚","sets":1,"reps":10,"rest":60,"tempo":{"start":"up","up":1,"top":1,"down":2}},
           {"exercise":"a65-side","name":"扶椅侧抬腿","sets":1,"reps":8,"perSide":true,"rest":60,"tempo":{"start":"up","up":2,"down":2}},
           {"exercise":"a65-wall","name":"扶墙俯卧撑","sets":1,"reps":8,"rest":60,"tempo":{"start":"down","down":2,"up":1}},
           {"exercise":"a65-row","name":"坐姿夹背划船","sets":1,"reps":10,"rest":60,"tempo":{"start":"up","up":1,"top":2,"down":2}}]}]},
         "follow":[{"name":"扶椅前后脚站","reason":"平衡动作照计划单上的原文做"}],
         "notes":["本周不做：脚跟脚尖走"],
         "checks":[{"kind":"readiness"},{"kind":"fall","ask":"上次练完以后，有没有摔倒、差点摔倒、头晕","stop":"今天先不跟练：告诉家人，先问医生。"},
                   {"kind":"condition","condition":"家里没有别人","ask":"训练的时候，是不是家里只有你一个人","recorded":false,"conservative":true,
                    "hint":"和档案记的不一样时，照成品原文换做法（扶台面侧向走那一项）","stop":"今天和档案记的不一样，这节课是照档案排的：先在网页上改训练条件、重新发课，再来练"}],
         "minutes":8}
    """.trimIndent()

    @Test
    fun todayChecksAndStartBarOnMi6() {
        setOrientation(landscape = false)
        val profile = CachedProfileEntity("p65", "夏老", "a65", "65岁以上-椅子辅助版", true, false, null, null, "2026-11-02T00:00:00Z")
        val course = CachedCourseEntity("c65", "p65", "a65-w1-A", "第 1 周 · A 日", 1, 1, "A", false, "h", seniorEnvelope, null, "active", null, "2026-11-02T00:00:00Z", batchId="batch")
        var started = 0
        safe {
            TodayScreen(
                profiles = listOf(profile), activeProfile = profile, isMobileBound = true, courses = listOf(course),
                pendingSessions = emptyList(), clockSkewAlert = null, busy = false, error = null, message = null,
                onSelectProfile = {}, onRefresh = {}, onSyncPending = {}, dayActions = fixtureActions("p65","a65") { started++ }, onOpenSettings = {},
            )
        }
        rule.waitForIdle()
        rule.onNodeWithTag("day-fall").assertExists()
        rule.onNodeWithTag("day-near").assertExists()
        rule.onNodeWithTag("day-start").assertDoesNotExist()
        rule.answerSafety()
        val start = rule.onNodeWithTag("day-start")
        start.assertIsNotEnabled()
        rule.onNodeWithTag("senior-solo").assertDoesNotExist()
        rule.onNodeWithTag("senior-accompanied").performScrollTo().performClick()
        rule.onNodeWithText("改用逐组确认").assertDoesNotExist()
        start.assertIsEnabled().performScrollTo().performClick()
        assertEquals(1, started)
        scrollToEnd()
        val disclaimer = bounds("today-disclaimer")
        val bar = bounds("day-start")
        assertTrue("声明和开练按钮不能重叠", disclaimer.top >= bar.bottom - 1f)

    }

    @Test
    fun seatedCounterIsOptionalAndNeverAdvancesPlayback() {
        val course = Json { ignoreUnknownKeys = true }.decodeFromString(
            CourseDto.serializer(), Json.parseToJsonElement(seniorEnvelope).jsonObject.getValue("course").toString())
        val training = course.copy(coaching = course.coaching!!.copy(breathing = com.yangxia.app.player.BreathingDto("课前呼吸")))
        val st = WorkoutSessionState(status = WorkoutPhaseStatus.PAUSED, course = training, standPending = true,
            seniorPolicy = com.yangxia.app.day.SeniorPolicy(true, false), supervision = "family")
        safe { WorkoutScreen(st, emptyMap(), emptyMap(), {}, {}, {}, {}) }
        rule.onNodeWithText("改用逐组确认").assertDoesNotExist()
        rule.onNodeWithText("跟提示练习").performScrollTo().performClick()
        rule.onNodeWithText("停止提示，恢复自然呼吸").performScrollTo().performClick()
        rule.onNodeWithText("已完成呼吸练习，查看坐站起").performScrollTo().performClick()
        val play = rule.onNodeWithText("已坐稳，开始后续播放")
        play.assertIsEnabled()
        rule.onNodeWithText("已坐稳，确认一组").assertDoesNotExist()
        rule.onNodeWithText("改用逐组确认").performScrollTo().performClick()
        val mark = rule.onNodeWithText("已坐稳，确认一组")
        mark.performScrollTo().performClick()
        mark.assertIsNotEnabled()
        rule.onNodeWithTag("stand-emergency").assertIsDisplayed()
        rule.onNodeWithText("结束本次练习").assertIsDisplayed()
        rule.onNodeWithText("已确认 1 / 1 组").assertExists()
        rule.onNodeWithText("撤销上一组").performScrollTo().performClick()
        mark.assertIsEnabled()
        play.assertIsEnabled()
    }

    // ---------- 练完：最后一项能滚到底部按钮上面 ----------

    @Test
    fun balanceRequiresFreshCheckAndDisappearsWhenTheCourseIsNoLongerAllowed() {
        val raw = Json.parseToJsonElement(seniorEnvelope).jsonObject.getValue("course")
        val base = Json { ignoreUnknownKeys = true }.decodeFromString(CourseDto.serializer(),raw.toString())
        val hint = "仅测试本次平衡提示"
        val course = base.copy(coaching=base.coaching!!.copy(
            seniorGuide=com.yangxia.app.player.SeniorGuideDto(false,listOf(hint))))
        var current by androidx.compose.runtime.mutableStateOf<com.yangxia.app.day.SeniorPolicy?>(
            com.yangxia.app.day.SeniorPolicy(true,false))
        safe {
            SummaryScreen(profileCode="样例",course=course,initialSetsDone=course.allItems().map { 1 },
                busy=false,onSubmit={_,_,_,_ -> },onDiscard={},balancePolicy=current)
        }
        rule.onNodeWithText("喝了酒的当天不做平衡练习。").assertExists()
        rule.onNodeWithText(hint).assertDoesNotExist()
        rule.onNodeWithTag("senior-solo").assertDoesNotExist()
        rule.onNodeWithTag("senior-accompanied").performScrollTo().performClick()
        rule.onNodeWithText(hint).assertExists()
        rule.runOnIdle { current=null }
        rule.onNodeWithText(hint).assertDoesNotExist()
        rule.onNodeWithTag("summary-save").assertExists()
        rule.runOnIdle { current=com.yangxia.app.day.SeniorPolicy(true,false) }
        rule.onNodeWithText(hint).assertDoesNotExist()
    }

    @Test
    fun summaryScrollsClearOfBottomBarOnMi6() {
        val f = fixture()
        setOrientation(landscape = false)
        val course: CourseDto = f.plan.course
        safe {
            SummaryScreen(profileCode = "小夏", course = course, initialSetsDone = course.allItems().map { 1 }, busy = false, elapsedSec = 485.0,
                onSubmit = { _, _, _, _ -> }, onDiscard = {})
        }
        rule.waitForIdle()
        rule.onNodeWithTag("summary-details").performScrollTo().performClick()
        scrollToEnd()
        val note = bounds("summary-note")
        val bottom = bounds("summary-bottom")
        Log.i("Mi6Ui", "练完（滚到底）" + describe("summary-note", note) + "；" + describe("summary-bottom", bottom))
        assertTrue("练完：备注滚到底以后被底部按钮压住", note.bottom <= bottom.top + 1f)
        assertLayout("练完（底部）", listOf("summary-bottom"))
        assertNotNull(rule.onNodeWithText("先选整体感受").fetchSemanticsNode())
    }
}
