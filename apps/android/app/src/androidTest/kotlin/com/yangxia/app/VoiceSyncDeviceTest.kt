package com.yangxia.app

import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.data.VoiceScripts
import com.yangxia.app.data.VoiceScriptWindowSpec
import com.yangxia.app.data.VoiceStatus
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.voiceScope
import com.yangxia.app.day.DayState
import com.yangxia.app.day.dayJson
import com.yangxia.app.day.owner
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import java.util.concurrent.CountDownLatch
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 仅限临时库和独立测试包。账号与扫码测试都核对服务端授权、两种时间轴和本机退订。 */
@RunWith(AndroidJUnit4::class)
class VoiceSyncDeviceTest {
    private val app = InstrumentationRegistry.getInstrumentation().targetContext
    private val args = InstrumentationRegistry.getArguments()

    @Test fun liveServerDownloadsVoice() = runBlocking { live(bound = false) }
    @Test fun liveServerBoundDownloadsVoice() = runBlocking { live(bound = true) }

    private suspend fun live(bound: Boolean) {
        val url = args.getString("voiceServer")
        assumeTrue("仅在已准备合成培训课的回环服务上联调", url != null)
        val server = checkNotNull(url)
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null)
        val original = repo.prefsStore.prefsFlow.first()
        var offMarker: java.io.File? = null
        try {
            approveFixtureServer(server)
            repo.prefsStore.update { DevicePrefs() }
            val login = if (bound) repo.loginWithPairCode(server, checkNotNull(args.getString("voicePair")))
                else repo.loginWithPassword(server, checkNotNull(args.getString("voiceLogin")), checkNotNull(args.getString("voicePassword")))
            assertEquals(if (bound) "mobile_bound" else "mobile_account", login.sessionKind)
            assertNotNull(login.sessionId)
            val id = login.grants.keys.single()
            val key = checkNotNull(login.voiceScope(id))
            // 仅清理本空白合成账号在本次测试中创建的关闭标记，避免下个用例继承。
            val marker = app.noBackupFilesDir.resolve("training-voice-v1/off-" + key.preference)
            check(!marker.exists()) { "请用全新合成站点，保留原收听偏好" }
            offMarker = marker
            repo.refreshTodayForProfile(id)
            val row = repo.db.courseDao().listByProfile(id).single {
                it.status == "active" && it.day == "A" && !it.half && it.variant.isEmpty()
            }
            val local = repo.buildPlanForCachedCourse(row, DevicePrefs(), null).third
            val remote = checkNotNull(repo.api.fetchCoursePrecomputedPlan(server, login.token, row.courseRecordId))
            // 本用例是独立成人第一次在这台设备取课。取到声音不等于已经看过须知或开练。
            suspend fun assertNoStart() {
                assertEquals(YangXiaRepository.StartBlock.READ_FIRST, repo.startBlock(id))
                val cached = checkNotNull(repo.db.dayDao().cache(id))
                assertEquals(login.owner(id), cached.owner)
                assertNull(cached.blocked)
                assertTrue(dayJson.decodeFromString(DayState.serializer(), cached.state).starts.isEmpty())
                assertTrue(repo.db.dayDao().list(cached.owner).isEmpty())
                assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
            }
            val manifest = repo.api.voiceManifest(login, id)
            assertNoStart()
            if (bound && args.getString("voiceAllowed") != "true") {
                assertTrue(manifest.voices.isEmpty())
                assertNull(repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, login.owner(id), local, null))
                return
            }
            assertTrue(manifest.voices.any { it.courseRecordId == row.courseRecordId })
            val ready = withTimeout(20_000) { repo.voices.settings(repo, key).first { it?.status == VoiceStatus.READY } }
            val clip = checkNotNull(repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, login.owner(id), local, null))
            assertEquals(4_410_000, clip.pcm.size)
            assertTrue(repo.voiceAllowed(clip.pin))
            assertEquals(clip.pin, repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, login.owner(id), remote, clip.pin)?.pin)
            assertNull(repo.prepareVoice(id, row.courseRecordId, "another", login.owner(id), local, null))
            assertNull(repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, "another", local, null))
            repo.voices.setEnabled(repo, checkNotNull(ready), false)
            assertFalse(repo.voiceAllowed(clip.pin))
            assertNull(repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, login.owner(id), local, clip.pin))
            assertNoStart()
        } finally {
            repo.clearFixture()
            offMarker?.let { if (it.exists()) check(it.delete()) }
            repo.prefsStore.update { original }
            repo.quickJsProvider.close()
        }
    }

    @Test fun twoRefreshesShareTheFileButNotTheAuthorityCheck() = runBlocking { refreshWhileDownloading(false) }
    @Test fun withdrawalDuringTransferKeepsTheOldResponseOutOfCache() = runBlocking { refreshWhileDownloading(true) }

    private suspend fun refreshWhileDownloading(revoke: Boolean) {
        check(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null)
        val prefs = repo.prefsStore.prefsFlow.first()
        val id = "00000000-0000-4000-8000-0000000000ef"
        try {
            val row = voiceRow(repo, id)
            VoiceFixture(row).use { server ->
                val login = AuthCredentials(server.baseUrl, "voice-test", "mobile_bound", id, "样例", null,
                    sessionId = "refresh-binding").verified(id)
                val scope = checkNotNull(login.voiceScope(id))
                repo.tokenStore.saveCredentials(login)
                repo.prefsStore.update { DevicePrefs(activeProfileId = id) }
                repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版",
                    true, false, null, null, "t"))
                repo.db.courseDao().upsertAll(listOf(row))
                repo.db.dayDao().store(dayFixture(id, "a18", login.owner(id), blankDay()).cache)
                val hold = CountDownLatch(1)
                server.holdFile = hold
                repo.refreshVoice(id)
                withTimeout(5_000) { while (server.downloads == 0) delay(20) }
                server.revoked = revoke
                repo.refreshVoice(id)
                withTimeout(5_000) { while (server.manifests.get() < 2) delay(20) }
                suspend fun waitFor(status: VoiceStatus) = withTimeout(10_000) {
                    repo.voices.settings(repo, scope).first { it?.status == status }
                }
                if (revoke) waitFor(VoiceStatus.NO_MATCH)
                hold.countDown()
                if (!revoke) waitFor(VoiceStatus.READY)
                val plan = repo.buildPlanForCachedCourse(row, DevicePrefs(), null).third
                val clip = repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, login.owner(id), plan, null)
                assertEquals(!revoke, clip != null)
                assertEquals(1, server.downloads)
                assertEquals(2, server.manifests.get())
                val files = app.noBackupFilesDir.resolve("training-voice-v1").resolve(scope.key)
                    .listFiles().orEmpty().count { it.extension == "wav" }
                assertEquals(if (revoke) 0 else 1, files)
            }
        } finally {
            repo.clearFixture()
            repo.prefsStore.update { prefs }
            repo.quickJsProvider.close()
        }
    }

    /** 和脚本联调用相同样课的第二项、时长、分侧及指纹。不在正式注册表开放。 */
    @Test fun twoActualWindowsUseIndependentTracks() = runBlocking {
        check(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null)
        val original = repo.prefsStore.prefsFlow.first()
        val id = "00000000-0000-4000-8000-0000000000ec"
        val second = VoiceScripts.T022_R1.copy(
            scriptId = "T023-r1", totalSeconds = 52,
            windows = listOf(
                VoiceScriptWindowSpec(0, 10, 0, independent = true),
                VoiceScriptWindowSpec(10, 51, 4, independent = true, isReminder = true),
            ),
            match = VoiceScripts.T022_R1.match.copy(
                exercise = "split-squat", exerciseName = "原地分腿蹲", perSide = true,
                cuesHash = "c95f9ac48be31a4571014c91ab5f4a22ac0bd904dfa3eda7c07816b52cdb8e00",
                narrationHash = "e5a6d720efa7b38bcd0494ae6133900d4d8787035b0cd487e383f650ff5c5659",
            ),
        )
        try {
            val row = voiceRow(repo, id)
            VoiceScripts.registerForTest(second).use {
                VoiceFixture(row, second).use { server ->
                    val login = AuthCredentials(server.baseUrl, "voice-test", "mobile_bound", id, "样例", null,
                        sessionId = "multi-recordings").verified(id)
                    repo.tokenStore.saveCredentials(login)
                    repo.prefsStore.update { DevicePrefs(activeProfileId = id) }
                    repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版",
                        true, false, null, null, "t"))
                    repo.db.courseDao().upsertAll(listOf(row))
                    repo.db.dayDao().store(dayFixture(id, "a18", login.owner(id), blankDay()).cache)
                    val plan = repo.buildPlanForCachedCourse(row, DevicePrefs(), null).third
                    suspend fun read(pins: Set<String>? = null) =
                        repo.prepareVoices(id, row.courseRecordId, row.snapshotHash, login.owner(id), plan, pins)
                    server.corrupt = true
                    server.waitFor(repo, VoiceStatus.PARTIAL)
                    assertEquals("T023-r1", read().single().scriptId)
                    server.corrupt = false
                    server.download(repo)
                    val pair = read()
                    assertEquals(listOf("T022-r1", "T023-r1"), pair.map { it.scriptId })
                    assertEquals(listOf(4_410_000, 4_586_400), pair.map { it.pcm.size })
                    assertEquals(3, server.downloads)
                    assertEquals(pair.last().pin, read(setOf(pair.last().pin)).single().pin)
                    val freshPin = ActivityScenario.launch(ComponentActivity::class.java).use {
                        AndroidAudioEngine(app, enableTts = false).use { engine ->
                            val outputs = pair.map { voice ->
                                engine.prepareRecording(voice.pcm, checkNotNull(VoiceScripts.byId(voice.scriptId)))
                            }
                            try {
                                for (track in outputs) {
                                    assertTrue(track.play(0, 10))
                                    Thread.sleep(350)
                                    assertTrue(checkNotNull(track.playedFrames()) > 0)
                                    assertTrue(track.pause())
                                    assertTrue(track.play(null, 10))
                                    track.stop()
                                }
                                server.revokeSecond = true
                                repo.refreshVoice(id)
                                withTimeout(10_000) { while (repo.voiceAllowed(pair.last().pin)) delay(25) }
                                assertTrue(repo.voiceAllowed(pair.first().pin))
                                // 原课续播使用开练时的引用。新开练独立核权，不延长原课期限。
                                val remaining = read(pair.map { it.pin }.toSet()).single()
                                assertEquals(pair.first().pin, remaining.pin)
                                assertTrue(read(setOf(pair.last().pin)).isEmpty())
                                val fresh = read().single()
                                assertNotEquals(remaining.pin, fresh.pin)
                                assertEquals(remaining.scriptId, fresh.scriptId)
                                assertArrayEquals(remaining.pcm, fresh.pcm)
                                assertEquals(remaining.pin, read(setOf(remaining.pin)).single().pin)
                                assertTrue(repo.voiceAllowed(fresh.pin))
                                fresh.pin
                            } finally {
                                outputs.forEach { it.close() }
                            }
                        }
                    }
                    server.withdraw(repo)
                    assertTrue(pair.none { repo.voiceAllowed(it.pin) })
                    assertFalse(repo.voiceAllowed(freshPin))
                    assertTrue(read(setOf(freshPin)).isEmpty())
                }
            }
        } finally {
            repo.clearFixture()
            repo.prefsStore.update { original }
            repo.quickJsProvider.close()
        }
    }

    @Test fun changedFileRechecksManifestAndKeepsGrantedPlayback() = runBlocking {
        check(app.packageName != "com.yangxia.app")
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null)
        val original = repo.prefsStore.prefsFlow.first()
        val id = "00000000-0000-4000-8000-0000000000ed"
        try {
            val row = voiceRow(repo, id)
            VoiceFixture(row).use { server ->
                val login = AuthCredentials(server.baseUrl, "voice-test", "mobile_bound", id, "样例", null,
                    sessionId = "refresh-replacement").verified(id)
                val scope = checkNotNull(login.voiceScope(id))
                repo.tokenStore.saveCredentials(login)
                repo.prefsStore.update { DevicePrefs(activeProfileId = id) }
                repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版",
                    true, false, null, null, "t"))
                repo.db.courseDao().upsertAll(listOf(row))
                repo.db.dayDao().store(dayFixture(id, "a18", login.owner(id), blankDay()).cache)
                val plan = repo.buildPlanForCachedCourse(row, DevicePrefs(), null).third
                suspend fun read(pin: String? = null) =
                    repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, login.owner(id), plan, pin)
                server.oldServer = true
                server.waitFor(repo, VoiceStatus.SERVER_UPDATE)
                assertEquals(0, server.downloads)
                assertNull(read())
                server.oldServer = false
                server.download(repo)
                val a = checkNotNull(read())
                val checks = server.manifests.get()
                server.switchDuringDownload = true
                repo.refreshVoice(id)
                withTimeout(15_000) {
                    while (server.downloads < 3) delay(20)
                    repo.voices.settings(repo, scope).first { it?.status == VoiceStatus.READY }
                }
                assertEquals(checks + 2, server.manifests.get())
                assertEquals(3, server.downloads)
                assertTrue(repo.voiceAllowed(a.pin))
                assertEquals(a.pin, read(a.pin)?.pin)
                val c = checkNotNull(read())
                assertNotEquals(a.pin, c.pin)
                assertEquals('C'.code.toByte(), c.pcm[101 - 62])
                server.withdraw(repo)
                assertFalse(repo.voiceAllowed(a.pin))
                assertFalse(repo.voiceAllowed(c.pin))
                assertNull(read())
                assertEquals("active", repo.db.courseDao().getByRecordId(row.courseRecordId)?.status)
            }
        } finally {
            repo.clearFixture()
            repo.prefsStore.update { original }
            repo.quickJsProvider.close()
        }
    }

    @Test fun corruptFileAndRebindingDoNotUnlockOldClip() = runBlocking {
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null)
        val prefs = repo.prefsStore.prefsFlow.first()
        val id = "00000000-0000-4000-8000-0000000000ee"
        try {
            val row = voiceRow(repo, id)
            VoiceFixture(row).use { server ->
                val login = AuthCredentials(server.baseUrl, "voice-test", "mobile_bound", id, "样例", null,
                    sessionId = "binding-A").verified(id)
                repo.tokenStore.saveCredentials(login)
                repo.prefsStore.update { DevicePrefs(activeProfileId = id) }
                repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版",
                    true, false, null, null, "t"))
                repo.db.courseDao().upsertAll(listOf(row))
                repo.db.dayDao().store(dayFixture(id, "a18", login.owner(id), blankDay()).cache)
                val plan = repo.buildPlanForCachedCourse(row, DevicePrefs(), null).third
                suspend fun read(pin: String? = null) =
                    repo.prepareVoice(id, row.courseRecordId, row.snapshotHash, login.owner(id), plan, pin)
                server.corrupt = true
                server.waitFor(repo, VoiceStatus.RETRY)
                assertNull(read())
                server.corrupt = false
                server.download(repo)
                val original = checkNotNull(read())
                assertEquals(2, server.downloads)
                val profileDir = app.noBackupFilesDir.resolve("training-voice-v1").resolve(checkNotNull(login.voiceScope(id)).key)
                val file = profileDir.listFiles()!!.single { it.extension == "wav" }
                java.io.RandomAccessFile(file, "rw").use { it.seek(6); it.write(82) }
                assertNull(read(original.pin))
                server.download(repo)
                assertEquals(3, server.downloads)
                checkNotNull(read())
                repo.tokenStore.saveCredentials(login.copy(token = "second", sessionId = "binding-B"))
                assertNull(read(original.pin))
                assertNull(read())
                assertEquals("active", repo.db.courseDao().getByRecordId(row.courseRecordId)?.status)
            }
        } finally {
            repo.clearFixture()
            repo.prefsStore.update { prefs }
            repo.quickJsProvider.close()
        }
    }
}
