package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.LessonReader.State
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import com.yangxia.app.player.*
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.After
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 合成收件、替身语音与真实离线图。画面几何和完整开练路径另由图示与流程用例验收。 */
@RunWith(AndroidJUnit4::class)
class MotionVoiceDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private var canStop = true

    @After fun release() {
        rule.runOnIdle {
            canStop = true
            stopRecoveryVoice()
        }
    }

    private val rest by lazy {
        val raw = InstrumentationRegistry.getInstrumentation().context.assets.open("data/rules.json")
            .bufferedReader().use { dayJson.parseToJsonElement(it.readText()) }.jsonObject
            .getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue("18-39岁-居家版")
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).stretches.getValue("rest").ordered()
    }

    @Test fun leavingTheChildPoseAlternativeDoesNotChangeTheClosingOrItsAvailableActions() {
        val calls = mutableListOf<String>()
        val index = mutableIntStateOf(15)
        val original = mutableStateOf(true)
        val available = mutableStateOf(true)
        val finished = mutableStateOf(false)
        rule.setContent {
            YangXiaTheme {
                if (original.value) RecoveryVoice(
                    rest[index.intValue], finished.value, false, false, true, true, DevicePrefs(voiceVol = 35),
                    alternativeAvailable = available.value,
                ) { update ->
                    object : RecoveryReadout {
                        override fun start(text: String, volume: Int) {
                            calls.add(text)
                            update(State.PLAYING)
                        }
                        override fun stop() = true
                    }
                }
            }
        }
        rule.waitUntil(5000) { rule.activity.hasWindowFocus() }
        val item = rule.onNodeWithTag("recovery-voice-item")
        item.performClick()
        rule.runOnIdle {
            assertTrue("停住 30 秒" in calls.single())
            assertTrue(stopRecoveryVoice())
            original.value = false
        }
        rule.onNodeWithTag("recovery-voice").assertDoesNotExist()
        rule.runOnIdle {
            index.intValue = 16
            original.value = true
        }
        item.performClick()
        rule.runOnIdle {
            val text = calls.last()
            assertTrue("婴儿式。跪坐，上身趴下双臂前伸，额头触地。" in text)
            assertTrue("两项合计 4 分钟，自行换项。" in text && "查看原文的替代做法" in text)
            assertFalse("上一项" in text || "背阔肌" in text || "30 秒" in text)
            available.value = false
        }
        // 同一项撤去入口时应停掉旧讲解，重新点击才读不带入口的版本。
        item.assertExists().performClick()
        rule.runOnIdle {
            assertEquals(3, calls.size)
            assertTrue("跪着膝盖疼就停下。" in calls.last())
            assertFalse("替代做法" in calls.last() || "注意事项" in calls.last())
            finished.value = true
        }
        item.assertDoesNotExist()
        rule.onNodeWithTag("recovery-voice-return").performClick()
        rule.runOnIdle {
            assertEquals(4, calls.size)
            assertTrue("回到原时段核对" in calls.last())
            assertFalse("替代" in calls.last() || "上一项" in calls.last())
        }
    }

    @Test fun readAndReleaseBothStopTheDemoAndFailedStopBlocksReplay() {
        val calls = mutableListOf<String>()
        val finished = mutableStateOf(false)
        val original = mutableStateOf(true)
        rule.setContent {
            YangXiaTheme {
                Column {
                    var playing by remember { mutableStateOf(false) }
                    LaunchedEffect(RecoveryReading.figureStopKey) { playing = false }
                    TextButton(onClick = { if (stopRecoveryVoice()) playing = true },
                        modifier = Modifier.testTag("demo-start")) {
                        Text(if (playing) "演示中" else "已停止")
                    }
                    if (original.value) RecoveryVoice(
                        rest[5], finished.value, false, false, true, true, DevicePrefs(voiceVol = 35),
                    ) { update ->
                        object : RecoveryReadout {
                            override fun start(text: String, volume: Int) {
                                calls.add(text)
                                update(State.PLAYING)
                            }
                            override fun stop() = canStop
                        }
                    }
                }
            }
        }
        rule.waitUntil(5000) { rule.activity.hasWindowFocus() }
        val demo = rule.onNodeWithTag("demo-start")
        val item = rule.onNodeWithTag("recovery-voice-item")
        val back = rule.onNodeWithTag("recovery-voice-return")
        demo.performClick()
        rule.onNodeWithText("演示中").assertExists()
        item.performClick()
        rule.onNodeWithText("已停止").assertExists()
        rule.runOnIdle {
            assertTrue(calls.single().contains("左脚踝搭在右膝"))
            canStop = false
        }
        demo.performClick()
        rule.onNodeWithText("已停止").assertExists()
        rule.onNodeWithTag("recovery-voice-stop").assertExists()
        rule.runOnIdle { canStop = true }
        demo.performClick()
        rule.onNodeWithText("演示中").assertExists()
        back.performClick()
        rule.onNodeWithText("已停止").assertExists()
        rule.runOnIdle {
            assertTrue(calls.last().startsWith("吸气，松开"))
            original.value = false
        }
        rule.onNodeWithTag("recovery-voice").assertDoesNotExist()
        rule.runOnIdle {
            assertNull(RecoveryReading.active)
            finished.value = true
            original.value = true
        }
        item.assertDoesNotExist()
        back.assertExists()
        assertEquals(2, calls.size)
    }

    private fun example(id: String, omitPlank: Boolean = false): Pair<CachedCourseEntity, DeliveryEnvelopeDto> {
        val tap = id == "shoulder-tap"
        val source = CourseSourceDto(product = if (tap) "18-39岁-纯徒手版" else "18-39岁-居家版",
            templates = "sample", week = 2, day = when (id) { "dead-bug" -> "A"; "ytw" -> "C"; else -> "B" },
            plan = "yangxia.plans/1", segment = 1, type = "标准", phase = "起始")
        val items = when (id) {
            "shoulder-tap" -> listOf(CourseItemDto(exercise = "wall-angel", name = "墙面天使"),
                CourseItemDto(exercise = "side-plank", name = "侧平板支撑", mode = "timed"))
            "ytw" -> listOf(CourseItemDto(exercise = "rear-fly", name = "反向飞鸟"),
                CourseItemDto(exercise = "superman", name = "超人式"))
            else -> listOf(
                CourseItemDto(exercise = "plank", name = "平板支撑", mode = "timed"),
                CourseItemDto(
                    exercise = id, name = "死虫式", mode = "alternating", sets = 3, reps = 12,
                    alternate = AlternateDto("rightLeg"), tempo = TempoDto(start = "up", up = 2.0, down = 2.0),
                    quote = listOf("慢慢伸直右腿同时左手向头顶伸 → 收回 → 换边"),
                ),
            )
        }
        val manual = if (tap) ManualAlternateDto(
            exercise = id, name = "平板肩点·标准", at = 1, level = 2, sets = 3, reps = 10, rest = 60,
            cues = CuesDto(how = "双手撑地做高位平板，双脚分开比肩宽，一手轻碰对侧肩膀，停一下，放回再换手", breath = "碰到停一下，把气呼完"),
            quote = listOf("碰到停一下，把气呼完 → 吸气，放回约 1 秒 → 换另一只手"),
        ) else null
        val course = CourseDto(id = "example", source = source, coaching = CoachingDto(manualAlternate = manual),
            blocks = listOf(CourseBlockDto(items = if (omitPlank) items.drop(1) else items)))
        val follow = if (id != "ytw") emptyList() else listOf(buildJsonObject {
            put("name", "俯卧 YTW")
            put("reason", "在「超人式」前暂停 · 本次 2 组，每个字母 12 次，组间休息 60 秒。一组是 Y、T、W 各 12 次")
            put("at", 1)
        })
        val env = DeliveryEnvelopeDto(course = course, templateHash = "hash", templateVersion = "sample", follow = follow)
        return CachedCourseEntity("record", "p", course.id, course.name, 1, 2, source.day!!, false,
            "snapshot", dayJson.encodeToString(env), null, "active", null, "sample", batchId = "batch") to env
    }

    @Test fun onlyTheDeliveredExampleOpensAndReplacementOrInvalidationRemovesIt() {
        val selected = mutableStateOf(example("dead-bug", omitPlank = true))
        val available = mutableStateOf(true)
        rule.setContent {
            YangXiaTheme {
                val (row, envelope) = selected.value
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    CourseMotionPreview(row, envelope, available = { available.value && hasGuideFigure("preview", it) }) { id ->
                        GuideFigure("preview", id, beforePlay = ::stopRecoveryVoice, stopKey = RecoveryReading.figureStopKey)
                    }
                }
            }
        }
        val panel = rule.onNodeWithTag("recovery-figure")
        val canvas = rule.onNodeWithTag("recovery-figure-canvas")
        fun assertClosed() {
            panel.assertDoesNotExist()
            canvas.assertDoesNotExist()
        }
        fun assertBoth(title: String) {
            panel.assertExists()
            canvas.performScrollTo().assertIsDisplayed().assertContentDescriptionEquals("$title · 侧面、俯视（从上往下看）")
            rule.onNodeWithTag("recovery-figure-view-0").assertIsSelected()
        }
        assertClosed()
        rule.onNodeWithTag("course-preview-dead-bug").assertDoesNotExist()
        for ((id, title) in listOf("dead-bug" to "死虫式", "shoulder-tap" to "平板肩点", "ytw" to "俯卧 YTW")) {
            rule.runOnIdle { selected.value = example(id) }
            val button = rule.onNodeWithTag("course-preview-$id")
            assertClosed()
            button.performScrollTo().performClick()
            assertBoth(title)
            rule.onNodeWithTag("recovery-figure-view-1").performScrollTo().performClick()
            canvas.assertContentDescriptionEquals("$title · 侧面")
            button.performScrollTo().performClick()
            assertClosed()
            button.performScrollTo().performClick()
            assertBoth(title)
        }
        rule.runOnIdle { selected.value = example("dead-bug") }
        assertClosed()
        rule.onNodeWithTag("course-preview-ytw").assertDoesNotExist()
        rule.runOnIdle {
            selected.value = example("ytw")
            available.value = false
        }
        assertClosed()
        rule.onNodeWithTag("course-preview-ytw").assertDoesNotExist()
        rule.runOnIdle { available.value = true }
        assertClosed()
        rule.onNodeWithTag("course-preview-ytw").performScrollTo().performClick()
        assertBoth("俯卧 YTW")
        rule.runOnIdle { selected.value = selected.value.let { (row, env) -> row.copy(status = "invalidated") to env } }
        assertClosed()
        rule.onNodeWithTag("course-preview-ytw").assertDoesNotExist()
        rule.onNodeWithTag("recovery-voice").assertDoesNotExist()
    }
}
