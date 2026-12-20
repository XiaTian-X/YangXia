package com.yangxia.app

import android.os.Process
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.lifecycle.ViewModelProvider
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.voiceScope
import com.yangxia.app.day.owner
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.AppViewModel
import java.io.File
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 空隔离包单独运行两次，分别传 -e voiceRecovery prepare 和 verify。中间强停该包，保留数据。 */
@RunWith(AndroidJUnit4::class)
class VoiceRecoverySettingsDeviceTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val id = "00000000-0000-4000-8000-0000000000f1"
    private val prefix = "voice-recovery-"

    private fun awaitNode(matcher: SemanticsMatcher) {
        rule.waitUntil(timeoutMillis = 15_000) {
            rule.onAllNodes(matcher).fetchSemanticsNodes(atLeastOneRootRequired = false).isNotEmpty()
        }
    }

    @Test fun corruptIndexKeepsRecoverySwitch() = runBlocking {
        val phase = InstrumentationRegistry.getArguments().getString("voiceRecovery")
        assumeTrue(phase != null)
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        check(app.packageName.startsWith("com.yangxia.app.") && phase in listOf("prepare", "verify"))
        val repo = YangXiaRepository(app)
        val root = app.noBackupFilesDir.resolve("training-voice-v1")
        val prefs = repo.prefsStore.prefsFlow.first()
        var owned = false
        var keepForRestart = false
        var offMarker: File? = null
        try {
            check(repo.checkpointStore.load() == null)
            if (phase == "prepare") {
                check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered)
                owned = true
                val row = voiceRow(repo, id)
                VoiceFixture(row).use { server ->
                    val login = AuthCredentials(server.baseUrl, prefix + Process.myPid(), "mobile_bound",
                        id, "样例", null, sessionId = "recovery-test").verified(id)
                    repo.tokenStore.saveCredentials(login)
                    repo.prefsStore.update { DevicePrefs(activeProfileId = id) }
                    repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版",
                        true, false, null, null, "t"))
                    repo.db.courseDao().upsertAll(listOf(row))
                    repo.db.dayDao().store(dayFixture(id, "a18", login.owner(id)).cache)
                    server.download(repo)
                    val dir = root.resolve(checkNotNull(login.voiceScope(id)).key)
                    val digest = dir.listFiles()!!.single { it.extension == "wav" }.nameWithoutExtension
                    val index = dir.resolve("clips.json")
                    val json = index.readText()
                    check(digest in json)
                    // 只损坏一个摘要字符，保留可读的 JSON 和完好的录音文件。
                    index.writeText(json.replace(digest, "g" + digest.drop(1)))
                }
                keepForRestart = true
                return@runBlocking
            }

            val login = checkNotNull(repo.tokenStore.loadCredentials())
            check(login.token.startsWith(prefix) && login.token.removePrefix(prefix).toInt() != Process.myPid())
            check(login.serverUrl.startsWith("http://127.0.0.1:") && login.sessionId == "recovery-test")
            check(repo.db.profileDao().listAll().map { it.profileId } == listOf(id))
            val key = checkNotNull(login.voiceScope(id))
            owned = true
            offMarker = root.resolve("off-" + key.preference)
            repo.prefsStore.update { DevicePrefs(activeProfileId = id) }
            repo.prefsStore.finishReminderSetup()
            ActivityScenario.launch(MainActivity::class.java).use { activity ->
                awaitNode(hasText("刷新"))
                rule.onNodeWithText("设置").assertIsDisplayed().performClick()
                val tip = hasText("录音暂时不可用", substring = true) and hasText("联网", substring = true) and
                    hasText("今天", substring = true) and hasText("刷新", substring = true)
                awaitNode(tip)
                rule.onNode(tip).performScrollTo().assertIsDisplayed()
                rule.onNodeWithText("使用自录讲解").performScrollTo().assertIsDisplayed()
                val toggle = hasTestTag("recorded-voice-switch")
                rule.onNode(toggle).performScrollTo().assertIsOn().assertIsDisplayed().performClick()
                awaitNode(toggle and isOff())
                rule.onNode(tip).assertDoesNotExist()
                activity.onActivity {
                    assertEquals(VoiceStatus.OFF, ViewModelProvider(it)[AppViewModel::class.java].voiceSetting.value?.status)
                }
            }
            assertFalse(root.resolve(key.key).exists())
            assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
        } finally {
            if (owned) {
                if (!keepForRestart) repo.clearFixture()
                offMarker?.delete()
                repo.prefsStore.update { prefs }
            }
            repo.quickJsProvider.close()
        }
    }
}
