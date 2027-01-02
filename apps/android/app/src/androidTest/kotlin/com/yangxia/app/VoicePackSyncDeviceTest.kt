package com.yangxia.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.OnlineShortAction
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.voiceScope
import com.yangxia.app.day.DayState
import com.yangxia.app.day.dayJson
import com.yangxia.app.day.owner
import com.yangxia.app.storage.DevicePrefs
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 只接回环临时站点和空白隔离包。内置女声与站点相同，男声为已核前代的后继测试信号。 */
@RunWith(AndroidJUnit4::class)
class VoicePackSyncDeviceTest {
    @Test fun liveDuplicateUpdateResumeAndRestore() = runBlocking {
        val app = InstrumentationRegistry.getInstrumentation().targetContext
        val args = InstrumentationRegistry.getArguments()
        val url = args.getString("voiceServer")
        assumeTrue(app.packageName != "com.yangxia.app" && args.getString("voicePackFixture") == "true" &&
            url?.matches(Regex("http://127[.]0[.]0[.]1:[0-9]+")) == true)
        val server = checkNotNull(url)
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null)
        val original = repo.prefsStore.prefsFlow.first()
        var offMarker: java.io.File? = null
        try {
            approveFixtureServer(server)
            repo.prefsStore.update { DevicePrefs(shortTimbre = "male") }
            val login = repo.loginWithPassword(server, checkNotNull(args.getString("voiceLogin")),
                checkNotNull(args.getString("voicePassword")))
            val id = login.grants.keys.single()
            val key = checkNotNull(login.voiceScope(id))
            // 仅清理本空白合成账号在本次测试中创建的关闭标记，避免下个用例继承。
            val marker = app.noBackupFilesDir.resolve("training-voice-v1/off-" + key.preference)
            check(!marker.exists()) { "请用全新合成站点，保留原收听偏好" }
            offMarker = marker
            repo.refreshTodayForProfile(id)
            val row = repo.db.courseDao().listByProfile(id).single { it.status == "active" && it.day == "A" && it.variant.isEmpty() }
            val selected = repo.voices.online
            suspend fun state() = withTimeout(20_000) {
                checkNotNull(selected.settings(repo, key).first { it?.choices?.size == 2 })
            }
            val fresh = state()
            assertTrue(fresh.choices.single { it.timbre == "female" }.bundled)
            assertNull(fresh.update("female"))
            val update = checkNotNull(fresh.update("male"))
            assertFalse(update.installed)
            suspend fun start(pin: String? = null, resume: Boolean = false) =
                repo.voices.short(repo, id, row.courseRecordId, row.snapshotHash, login.owner(id), "male", pin, resume)
            assertNull(start())
            val audition = checkNotNull(selected.act(repo, update, OnlineShortAction.DOWNLOAD))
            assertTrue(audition.allowed())
            val ready = state().choices.single { it.timbre == "male" }
            assertTrue(ready.installed && !ready.selected)
            assertNull(start())
            selected.act(repo, ready, OnlineShortAction.USE)
            val playing = checkNotNull(start())
            assertEquals(audition.audio.contentId, playing.audio.contentId)
            assertTrue(playing.allowed())
            assertNull(start(null, true))
            assertNull(start("other", true))
            assertEquals(playing.pin, start(playing.pin, true)?.pin)
            val active = state().choices.single { it.selected }
            val current = withTimeout(20_000) {
                checkNotNull(repo.voices.settings(repo, key).first { it?.status == VoiceStatus.READY })
            }
            val plan = repo.buildPlanForCachedCourse(row, DevicePrefs(), null).third
            // 合成口令和另一来源的自录讲解不能按同声使用。
            assertTrue(repo.prepareVoices(id, row.courseRecordId, row.snapshotHash, login.owner(id), plan, null,
                "male", playing.audio.contentId, true, playing.audio.compatId, playing.pin).isEmpty())
            selected.act(repo, active, OnlineShortAction.RESTORE)
            assertFalse(playing.allowed())
            assertNull(start(playing.pin, true))
            assertNull(start())
            assertTrue(state().choices.single { it.timbre == "male" }.installed)
            repo.voices.setEnabled(repo, current, false)
            assertTrue(state().choices.any { it.timbre == "male" })
            val day = checkNotNull(repo.db.dayDao().cache(id))
            assertTrue(dayJson.decodeFromString(DayState.serializer(), day.state).starts.isEmpty())
            assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
            assertNull(repo.checkpointStore.load())
        } finally {
            repo.clearFixture()
            offMarker?.let { if (it.exists()) check(it.delete()) }
            repo.prefsStore.update { original }
            repo.quickJsProvider.close()
        }
    }
}
