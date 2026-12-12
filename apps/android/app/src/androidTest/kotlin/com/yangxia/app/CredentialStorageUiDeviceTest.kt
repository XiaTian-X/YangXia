package com.yangxia.app

import android.content.Context
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.security.CredentialState
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 只写入空隔离包的孤立样例字段。无需真实账号、设备密钥或服务器。 */
@RunWith(AndroidJUnit4::class)
class CredentialStorageUiDeviceTest {
    @get:Rule val rule = createEmptyComposeRule()

    private fun waitForLock() {
        rule.waitUntil(10_000) {
            rule.onAllNodes(hasText("暂时无法读取本机登录信息"))
                .fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
        rule.onNodeWithText("跟练提醒").assertDoesNotExist()
        rule.onNodeWithText("养夏跟练 · 连接服务端").assertDoesNotExist()
        rule.onNodeWithText("fixture-private-name", substring = true).assertDoesNotExist()
    }

    @Test fun coldStartRetryCancelThenConfirmLocalLogout() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        var ownsData = false
        try {
            assumeTrue("仅限空白隔离包", repo.isEmptyFixture())
            ownsData = true
            val prefs = app.getSharedPreferences("yangxia_secure_prefs", Context.MODE_PRIVATE)
            fun breakLogin() = check(prefs.edit().putString("username", "fixture-private-name").commit())
            breakLogin()
            ActivityScenario.launch(MainActivity::class.java).use {
                waitForLock()
                rule.onNodeWithText("退出本机登录").performScrollTo().assertIsDisplayed().performClick()
                rule.onNodeWithText("要退出本机登录吗？").assertIsDisplayed()
                rule.onNodeWithText("取消").performClick()
                rule.onNodeWithText("确认退出并保留待传").assertDoesNotExist()
                assertTrue(prefs.contains("username"))

                // 底层已恢复。未明确重读前，普通查询仍须锁定。
                check(prefs.edit().remove("username").commit())
                assertTrue(repo.tokenStore.readState() is CredentialState.Locked)
                rule.onNodeWithText("重新读取").performScrollTo().assertIsEnabled().performClick()
                rule.waitUntil(10_000) { repo.tokenStore.problem.value == null }
                rule.waitUntil(10_000) {
                    rule.onAllNodes(hasText("养夏跟练 · 连接服务端")).fetchSemanticsNodes().isNotEmpty()
                }

                // 首访提醒可能已弹出。运行中再次受阻必须立即遮住它。
                breakLogin()
                assertTrue(repo.tokenStore.readState() is CredentialState.Locked)
                waitForLock()
                rule.onNodeWithText("退出本机登录").performScrollTo().performClick()
                rule.onNodeWithText("确认退出并保留待传").assertIsEnabled().performClick()
                rule.waitUntil(10_000) { repo.tokenStore.problem.value == null }
                assertFalse(prefs.contains("username"))
                assertTrue(repo.tokenStore.readState() is CredentialState.Empty)
            }
        } finally {
            if (ownsData) repo.clearFixture()
            repo.quickJsProvider.close()
        }
    }
}
