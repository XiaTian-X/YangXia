package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.lifecycle.Lifecycle
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.yangxia.app.ui.screens.RecoveryFigure
import com.yangxia.app.ui.theme.YangXiaTheme
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 只显示独立组件。合成输入，不使用档案、音频服务、网络和权限。 */
@RunWith(AndroidJUnit4::class)
class RecoveryFigureDeviceTest {
    @get:Rule val rule = createAndroidComposeRule<ComponentActivity>()
    private val name = mutableStateOf("臀肌 · 仰卧 4 字")
    private val side = mutableStateOf(1)
    private val alternative = mutableStateOf(false)
    private val enabled = mutableStateOf(true)

    private fun open() {
        rule.setContent {
            YangXiaTheme {
                Column(Modifier.verticalScroll(rememberScrollState())) {
                    RecoveryFigure(name.value, side.value, alternative.value, enabled.value)
                }
            }
        }
    }

    private fun tag(key: String) = rule.onNodeWithTag("recovery-figure-$key")
    private fun frame() = tag("seek").fetchSemanticsNode().config[SemanticsProperties.ProgressBarRangeInfo].current

    @Test fun bothViewsAndChangingSideResetWithoutGuessingLeftOrRight() {
        open()
        tag("canvas").assertContentDescriptionEquals("臀肌 · 仰卧 4 字 · 侧面、俯视（从上往下看）")
        tag("view-2").performScrollTo().performClick().assertIsSelected()
        tag("canvas").assertContentDescriptionEquals("臀肌 · 仰卧 4 字 · 俯视（从上往下看）")
        tag("seek").performSemanticsAction(SemanticsActions.SetProgress) { it(20f) }
        assertEquals(20f, frame())
        tag("reset").performScrollTo().performClick()
        assertEquals(0f, frame())
        tag("play").performScrollTo().performClick()
        rule.waitUntil(4_000) { frame() > 0f }
        rule.runOnIdle { side.value = 2 }
        tag("play").assertTextEquals("播放图示")
        assertEquals(0f, frame())
        tag("view-0").assertIsSelected()
        rule.onNodeWithText("图仅示原例，以本侧文字为准", substring = true).assertExists()
        rule.onNodeWithText("左踝搭右膝", substring = true).assertExists()
        rule.onNodeWithText("右踝搭左膝", substring = true).assertDoesNotExist()
        rule.runOnIdle { name.value = "胸椎旋转 · 穿针" }
        rule.onNodeWithText("右手支撑", substring = true).assertExists()
        rule.onNodeWithText("左肩着地", substring = true).assertExists()
        rule.onNodeWithText("右肩着地", substring = true).assertDoesNotExist()
        rule.runOnIdle { alternative.value = true }
        tag("canvas").assertDoesNotExist()
        rule.onNodeWithText("替代姿势暂无对应图", substring = true).assertExists()
    }

    @Test fun closingTogglesImagesOnlyAndLeavesNoStalePlayer() {
        name.value = "猫牛式和婴儿式"
        side.value = 0
        open()
        tag("close-0").assertIsSelected()
        tag("canvas").assertContentDescriptionEquals("猫牛式 · 侧面、斜前方")
        tag("play").performScrollTo().performClick()
        tag("close-1").performScrollTo().performClick().assertIsSelected()
        tag("canvas").assertContentDescriptionEquals("婴儿式 · 侧面、斜前方")
        assertEquals(0f, frame())
        tag("play").performScrollTo().performClick()
        rule.waitUntil(4_000) { frame() > 0f }
        rule.activityRule.scenario.moveToState(Lifecycle.State.STARTED)
        rule.activityRule.scenario.moveToState(Lifecycle.State.RESUMED)
        tag("play").assertTextEquals("播放图示")
        assertTrue(frame() > 0f)
        rule.runOnIdle { enabled.value = false }
        rule.onNodeWithTag("recovery-figure").assertDoesNotExist()
        rule.runOnIdle { enabled.value = true }
        tag("close-0").assertIsSelected()
        assertEquals(0f, frame())
        rule.runOnIdle { alternative.value = true }
        tag("canvas").assertDoesNotExist()
    }
}
