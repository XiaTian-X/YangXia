package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.ui.Modifier
import androidx.compose.runtime.*
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.day.*
import com.yangxia.app.player.PreSessionCheckDto
import com.yangxia.app.storage.DevicePrefsStore
import com.yangxia.app.ui.screens.*
import com.yangxia.app.ui.theme.YangXiaTheme
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.*
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ExpansionDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val prefs by lazy { DevicePrefsStore(app) }
    private val id = "fixture-expansion"
    private val owner = "fixture-server"
    private val view by lazy { dayFixture(id,"a18",owner) }

    @Before fun isolated() {
        Assume.assumeTrue(app.packageName != "com.yangxia.app")
    }

    @After fun clean() {
        if (app.packageName != "com.yangxia.app") runBlocking { prefs.forgetGuidance(setOf(id)) }
    }

    @Test fun changingPlaceInvalidatesEveryAnswer() {
        val fields = FieldChecks()
        val prompts = listOf("额定承重和用途已核对","现场符合要求")
        runBlocking {
            prefs.savePlace(id,owner,"甲","low")
            prefs.savePlace(id,owner,"乙","high")
            check(prefs.places(id,"other").first().isEmpty())
            check(runCatching { prefs.savePlace(id,owner,"不能/保存","both") }.isFailure)
        }
        rule.setContent { YangXiaTheme {
            androidx.compose.foundation.layout.Column(Modifier.verticalScroll(rememberScrollState())) {
                FieldQuestions(prompts, fields, true, view)
            }
        } }
        rule.waitUntil(5000) { rule.onAllNodesWithText("甲 · 低杠").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText("甲 · 低杠").performScrollTo().performClick()
        rule.onNodeWithTag("gear-0").performScrollTo().performClick()
        check(fields.confirmed(prompts) == null)
        rule.onNodeWithTag("gear-1").performScrollTo().performClick()
        val proof = checkNotNull(fields.confirmed(prompts))
        check(proof() == prompts)
        rule.onNodeWithText("乙 · 高杠").performScrollTo().performClick()
        rule.onNodeWithTag("gear-0").assertDoesNotExist()
        rule.onNodeWithTag("bar-both").performScrollTo().performClick()
        check(proof().isEmpty() && fields.confirmed(prompts) == null)
        runBlocking {
            prefs.savePlace(id,owner,"甲",null)
            check(prefs.places(id,owner).first() == mapOf("乙" to "high"))
        }
    }

    @Test fun newLevelIsShownAgainWhenTextOrOwnerChanges() {
        var body by mutableStateOf("本级原文")
        var who by mutableStateOf(owner)
        rule.setContent { YangXiaTheme {
            androidx.compose.foundation.layout.Column {
                LevelCards(view.copy(cache=view.cache.copy(owner=who)),listOf(
                    PreSessionCheckDto(kind="level",condition="级别一",ask="第一级",hint=body)))
            }
        } }
        rule.onNodeWithText("本级原文").assertExists()
        rule.onNodeWithText("看过了，下次收起").performClick()
        rule.waitUntil(5000) { rule.onAllNodesWithText("再看要领").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithText("再看要领").performClick()
        rule.onNodeWithText("收起要领").performClick()
        rule.runOnIdle { body = "已修订" }
        rule.onNodeWithText("已修订").assertExists()
        rule.runOnIdle { body = "本级原文"; who = "另一个服务端" }
        rule.onNodeWithText("本级原文").assertExists()
    }

    @Test fun stretchWaitsForSideAndStopsOnNewRestriction() {
        val sequence = StretchSequence("样例章节",listOf("样例说明"),listOf(
            StretchStep("样例动作","照原文","自然呼吸",true,1),
            StretchStep("手动项","自行换项","自然呼吸",false)))
        val v = view.copy(spec=view.spec.copy(stretches=mapOf("rest" to sequence)))
        var current by mutableStateOf(v)
        rule.setContent {
            val a = fixtureActions(id,"a18")
            val guarded = DayActions(DayScreen(current),a.rules,{_,_->error("不应写入")},{_,_,_,_->},{_,_->},{},
                freshDay = { current })
            YangXiaTheme { StretchGuide(current,sequence,"拉伸",guarded) }
        }
        rule.onNodeWithTag("stretch-open").performClick()
        fun timed() {
            rule.waitUntil(5000) { rule.onAllNodes(hasTestTag("stretch-timer") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
            rule.onNodeWithTag("stretch-timer").performClick()
            rule.waitUntil(5000) { rule.onAllNodes(hasTestTag("stretch-next") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        }
        timed()
        rule.onNodeWithText("换侧").performClick()
        rule.onNodeWithText("就位后开始").assertExists()
        timed()
        rule.onNodeWithText("下一项").performClick()
        rule.onNodeWithText("手动项",substring=true).assertExists()
        rule.onNodeWithTag("stretch-timer").assertDoesNotExist()
        rule.runOnIdle { current = v.copy(state=v.state.copy(decision="按非训练日过",blocked=true)) }
        rule.waitUntil(5000) { rule.onAllNodesWithText("已停止").fetchSemanticsNodes().isNotEmpty() }
        rule.onNodeWithTag("stretch-next").assertDoesNotExist()
    }
}
