package com.yangxia.app

import android.content.Intent
import android.net.Uri
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 在空的独立包中验证首次引导。测试不代按系统授权，也不写任何健康确认。 */
@RunWith(AndroidJUnit4::class)
class ReminderSetupDeviceTest {
    @get:Rule val rule = createEmptyComposeRule()

    private fun await(text: String) {
        rule.waitUntil("等待界面显示「$text」", timeoutMillis = 10_000) {
            rule.onAllNodes(hasText(text)).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
    }

    @Test fun firstVisitCanSkipAndReopen() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue("只在独立测试包运行", app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        try {
            val prefs = repo.prefsStore
            assumeTrue("需要空的独立包", repo.tokenStore.loadCredentials() == null &&
                repo.db.profileDao().listAll().isEmpty() && !prefs.reminderSetup.first().seen)
            ActivityScenario.launch(MainActivity::class.java).use { activity ->
                await("跟练提醒")
                activity.recreate()
                await("跟练提醒")
                // MainActivity 消费链接后会清除 data。用新意图验证弹窗优先级，
                // 让 ActivityScenario 仍能按原启动意图识别重建后的页面。
                activity.onActivity {
                    it.startActivity(Intent(it.intent).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                        .setData(Uri.parse("yangxia://invalid")))
                }
                await("无效的外部拉起链接")
                rule.onNodeWithText("跟练提醒").assertDoesNotExist()
                rule.onNodeWithText("知道了").performClick()
                await("跟练提醒")
                rule.onNodeWithText("查看应用信息").performScrollTo().assertIsDisplayed()
                rule.onNodeWithText("继续使用").performClick()
                val saved = withTimeout(5_000) { prefs.reminderSetup.first { it.seen } }
                assertFalse(saved.askedNotifications)
                activity.recreate()
                await("养夏跟练 · 连接服务端")
                rule.onNodeWithText("跟练提醒").assertDoesNotExist()
                rule.onNodeWithText("通知、闹钟与省电设置").performScrollTo().performClick()
                await("跟练提醒")
                rule.onNodeWithText("继续使用").performClick()
                assertTrue(prefs.seenNoticesFlow.first().isEmpty())
                assertTrue(prefs.lookOkFlow.first().isEmpty())
            }
        } finally {
            repo.quickJsProvider.close()
        }
    }
}
