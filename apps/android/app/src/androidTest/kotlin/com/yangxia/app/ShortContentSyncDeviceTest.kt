package com.yangxia.app

import android.os.Bundle
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.File
import java.nio.file.Files
import com.yangxia.app.data.VoiceScope
import com.yangxia.app.data.voiceHash
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.bundledShortAudio
import com.yangxia.app.audio.playableBundledTimbre
import com.yangxia.app.data.OnlineShortAction
import com.yangxia.app.data.ShortStopStore
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.shortContentAllowed
import com.yangxia.app.data.voiceScope
import com.yangxia.app.day.owner
import com.yangxia.app.storage.DevicePrefs
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 仅空白隔离包和一次性回环合成站点。收到 ordinary 后由测试端撤回女声单版，
 * 收到 content 后按该女声与下载男声两份已核原件发内容停用，应用不持有任何管理员凭据。
 */
@RunWith(AndroidJUnit4::class)
class ShortContentSyncDeviceTest {
    @Test fun storageFailureAfterReceiptKeepsColdPlaybackLocked() = runBlocking {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(context.packageName != "com.yangxia.app")
        val key = VoiceScope("synthetic", "a".repeat(64), "b".repeat(64))
        val stopped = "c".repeat(64)
        val clean = "d".repeat(64)
        val folder = Files.createTempDirectory(context.cacheDir.toPath(), "short-stop-test-").toFile()
        try {
            val gate = ShortStopStore(folder)
            gate.activate(key)
            gate.checking(key) {
                val stage = File(folder, voiceHash(key.preference.toByteArray()) + ".json.pending")
                assertTrue(stage.mkdir())
                assertTrue(gate.record(key, setOf(stopped), complete = true).unknown)
                assertTrue(stage.delete())
            }
            val reboot = ShortStopStore(folder)
            reboot.activate(key)
            assertFalse(reboot.allowed(stopped))
            assertFalse(reboot.allowed(clean))
            reboot.checking(key) { reboot.record(key, setOf(stopped), complete = true) }
            assertFalse(reboot.allowed(stopped))
            assertTrue(reboot.allowed(clean))
        } finally {
            folder.deleteRecursively()
        }
        Unit
    }

    @Test fun sameScopeStopsAliasesAcrossOfflineRestartWithoutStoppingUnrelatedAudio() = runBlocking {
        val inst = InstrumentationRegistry.getInstrumentation()
        val app = inst.targetContext
        val args = InstrumentationRegistry.getArguments()
        val url = args.getString("voiceServer")
        assumeTrue(app.packageName != "com.yangxia.app" && args.getString("contentFixture") == "true" &&
            url?.matches(Regex("http://127[.]0[.]0[.]1:[0-9]+")) == true)
        val server = checkNotNull(url)
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null)
        val original = repo.prefsStore.prefsFlow.first()
        try {
            approveFixtureServer(server)
            repo.prefsStore.update { DevicePrefs(shortTimbre = "male") }
            val login = repo.loginWithPassword(server, checkNotNull(args.getString("voiceLogin")),
                checkNotNull(args.getString("voicePassword")))
            val id = login.grants.keys.single()
            val key = checkNotNull(login.voiceScope(id))
            repo.refreshTodayForProfile(id)
            val row = repo.db.courseDao().listByProfile(id).single { it.status == "active" && it.day == "A" && it.variant.isEmpty() }
            val online = repo.voices.online
            val female = checkNotNull(bundledShortAudio(app, "female"))
            val male = checkNotNull(bundledShortAudio(app, "male"))
            val state = withTimeout(20_000) { checkNotNull(online.settings(repo, key).first { it?.choices?.size == 2 }) }
            assertTrue(state.choices.single { it.timbre == "female" }.bundled)
            val choice = checkNotNull(state.update("male"))
            val sample = checkNotNull(online.act(repo, choice, OnlineShortAction.DOWNLOAD))
            val ready = checkNotNull(online.settings(repo, key).first()).choices.single { it.installed }
            online.act(repo, ready, OnlineShortAction.USE)
            val pin = checkNotNull(repo.voices.short(repo, id, row.courseRecordId, row.snapshotHash, login.owner(id), "male"))
            assertNotEquals(male.contentId, pin.audio.contentId)
            assertEquals(sample.audio.contentId, pin.audio.contentId)
            suspend fun signal(step: String, complete: (List<String>, Int) -> Boolean) {
                inst.sendStatus(2, Bundle().apply { putString("contentStep", step) })
                withTimeout(60_000) {
                    while (true) {
                        delay(700)
                        val manifest = repo.api.shortManifest(login, id)
                        if (manifest.completeStops && complete(manifest.blockedContentIds.orEmpty(), manifest.packs.size)) break
                    }
                }
                repo.refreshVoice(id)
            }
            signal("ordinary") { ids, count -> ids.isEmpty() && count == 1 }
            withTimeout(20_000) { online.settings(repo, key).first { it?.choices?.size == 1 } }
            assertEquals("female", playableBundledTimbre(app, "female"))
            assertTrue(pin.allowed())
            signal("content") { ids, count -> count == 0 && ids.toSet() == setOf(female.contentId, pin.audio.contentId) }
            val result = withTimeout(20_000) {
                checkNotNull(online.settings(repo, key).first { it?.contentBlockedTones == setOf("female", "male") })
            }
            assertEquals(setOf("female"), result.blockedBundledTones)
            assertTrue(result.choices.isEmpty())
            assertFalse(pin.allowed())
            assertFalse(shortContentAllowed(app, female.contentId))
            assertNotEquals("female", playableBundledTimbre(app, "female"))
            assertEquals("male", playableBundledTimbre(app, "male"))
            assertNull(repo.voices.short(repo, id, row.courseRecordId, row.snapshotHash, login.owner(id), "male", pin.pin, true))
            assertNull(online.act(repo, ready, OnlineShortAction.PREVIEW))
            val cold = ShortStopStore(app.noBackupFilesDir.resolve("short-stops-v1"))
            cold.activate(key)
            assertFalse(cold.allowed(female.contentId))
            assertFalse(cold.allowed(pin.audio.contentId))
            assertTrue(cold.allowed(male.contentId))
            assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
            assertNull(repo.checkpointStore.load())
        } finally {
            repo.clearFixture()
            repo.prefsStore.update { original }
            repo.quickJsProvider.close()
        }
    }
}
