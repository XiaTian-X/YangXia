package com.yangxia.app

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Bundle
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.core.content.ContextCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.data.YangXiaRepository
import com.yangxia.app.data.voiceScope
import com.yangxia.app.day.Start
import com.yangxia.app.day.owner
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutPlaybackService
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.DevicePrefs
import java.time.LocalDate
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 仅限空白隔离包。用一个已有的合成开练事件验证真实下载、断点和前台服务，不录音、不动系统时间。
 * 真冷启动时单独运行 offlineRecovery，分别带 -e voiceCold prepare 和 -e voiceCold verify。
 * 两次间强停隔离应用。第二次没有回环服务，必须凭原授权和断点恢复，不能获取新声音。
 */
@RunWith(AndroidJUnit4::class)
class VoicePlaybackDeviceTest {
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val app = inst.targetContext.applicationContext
    private val bus = WorkoutPlaybackBus
    private val id = "00000000-0000-4000-8000-0000000000fa"
    private val startId = "00000000-0000-4000-8000-0000000000fb"
    private val prefix = "voice-fixture-"
    private val prefs = DevicePrefs(voiceVol = 25, cueVol = 10, breathVol = 10, vibrate = false)

    @Test fun accountPlaybackPausesOnFocusLossAndStopsOnRevocation() = runBlocking {
        exercise() { repo, server, row ->
            start(repo, row)
            val before = bus.state.value
            val manager = checkNotNull(app.getSystemService(AudioManager::class.java))
            val other = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
                .setOnAudioFocusChangeListener { }
                .build()
            try {
                assertEquals(AudioManager.AUDIOFOCUS_REQUEST_GRANTED, manager.requestAudioFocus(other))
                await { it.status == WorkoutPhaseStatus.PAUSED && it.voiceState == "paused" }
            } finally {
                manager.abandonAudioFocusRequest(other)
            }
            val elapsed = bus.state.value.elapsedSec
            delay(350)
            assertEquals(WorkoutPhaseStatus.PAUSED, bus.state.value.status)
            assertEquals(elapsed, bus.state.value.elapsedSec, 0.0)
            bus.togglePause(app)
            await { it.voiceState == "playing" && it.elapsedSec > elapsed + 0.25 }
            assertEquals(before.voicePin, bus.state.value.voicePin)
            server.withdraw(repo)
            await { it.voiceState == "revoked" && it.voicePin == null && !it.narrating }
            assertEquals(WorkoutPhaseStatus.PLAYING, bus.state.value.status)
            assertEquals(listOf(startId), repo.requireDay(id).state.starts.map { it.id })
            bus.jumpStage(app, 1)
            await { it.voiceState != "revoked" && it.jumped }
            assertNull(bus.state.value.voicePin)
        }
    }

    @Test fun boundPlaybackStopsAtDayRollover() = runBlocking {
        exercise(bound = true) { repo, _, row ->
            start(repo, row)
            val current = repo.requireDay(id)
            val yesterday = current.state.copy(date = LocalDate.parse(current.state.date).minusDays(1).toString())
            repo.db.dayDao().store(dayFixture(id, "a18", current.cache.owner, yesterday).cache)
            await { it.status == WorkoutPhaseStatus.COMPLETED }
            val stopped = bus.state.value
            assertTrue(stopped.early)
            assertNotNull(stopped.stopReason)
            assertFalse(stopped.narrating)
            assertNull(stopped.voicePin)
            assertFalse(checkNotNull(repo.checkpointStore.load()).canResume)
        }
    }

    @Test fun forcedBuiltinDoesNotStartAPrivateTrack() = runBlocking {
        exercise { repo, _, row -> start(repo, row, prefs.copy(forceOfflineVoice = true), "builtin") }
    }

    @Test fun mutedSpeechDoesNotStartAPrivateTrack() = runBlocking {
        exercise { repo, _, row -> start(repo, row, prefs.copy(voiceVol = 0), "muted") }
    }

    // 单独传 -e voicePanel true。按仪器输出点系统通知中的暂停、继续，随后熄屏直至验证结束。
    @Test fun notificationPauseResumeAndScreenOff() = runBlocking {
        assumeTrue(InstrumentationRegistry.getArguments().getString("voicePanel") == "true")
        check(app.packageName != "com.yangxia.app")
        val manager = checkNotNull(app.getSystemService(NotificationManager::class.java))
        val power = checkNotNull(app.getSystemService(PowerManager::class.java))
        check(manager.areNotificationsEnabled() && power.isInteractive)
        fun current() = manager.activeNotifications.singleOrNull {
            it.id == 4201 && it.notification.channelId == "yangxia_workout_playback"
        }?.notification
        fun signal(step: String) = inst.sendStatus(2, Bundle().apply { putString("voicePanel", step) })
        suspend fun verifyNotification(paused: Boolean) {
            val title = if (paused) "已暂停 · " else "养夏跟练 · "
            await(15_000) { current()?.extras?.getCharSequence(Notification.EXTRA_TITLE)?.startsWith(title) == true }
            val note = checkNotNull(current())
            assertEquals(Notification.VISIBILITY_PRIVATE, note.visibility)
            assertEquals("暂停 / 继续", note.actions.single().title.toString())
            val redacted = checkNotNull(note.publicVersion).extras
            assertEquals("养夏跟练", redacted.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals(if (paused) "跟练已暂停" else "正在跟练", redacted.getCharSequence(Notification.EXTRA_TEXT).toString())
        }
        exercise { repo, _, row ->
            start(repo, row)
            val first = bus.state.value
            verifyNotification(false)
            signal("pause")
            await(20_000) { it.status == WorkoutPhaseStatus.PAUSED && it.voiceState == "paused" && !it.narrating }
            val paused = bus.state.value.elapsedSec
            verifyNotification(true)
            delay(500)
            assertEquals(paused, bus.state.value.elapsedSec, 0.0)
            signal("resume")
            await(25_000) { it.voiceState == "playing" && it.elapsedSec > paused + 0.25 }
            verifyNotification(false)
            val darkSince = AtomicLong()
            val screen = object : BroadcastReceiver() {
                override fun onReceive(context: Context, intent: Intent) {
                    darkSince.set(if (intent.action == Intent.ACTION_SCREEN_OFF) SystemClock.elapsedRealtime() else 0L)
                }
            }
            ContextCompat.registerReceiver(app, screen, IntentFilter(Intent.ACTION_SCREEN_OFF).apply {
                addAction(Intent.ACTION_SCREEN_ON)
            }, ContextCompat.RECEIVER_NOT_EXPORTED)
            try {
                signal("sleep")
                await(10_000) { darkSince.get() > 0 && !power.isInteractive }
                val off = darkSince.get()
                val elapsed = bus.state.value.elapsedSec
                await { st ->
                    check(off > 0 && off == darkSince.get() && !power.isInteractive)
                    check(st.voiceState == "playing" && st.narrating && st.voicePin == first.voicePin)
                    SystemClock.elapsedRealtime() - off >= 5_000 && st.elapsedSec - elapsed >= 5.0
                }
                signal("wake")
                await { power.isInteractive && it.voiceState == "playing" }
                assertEquals(first.voicePin, bus.state.value.voicePin)
                assertEquals(first.sets, bus.state.value.sets)
                assertEquals(listOf(startId), repo.requireDay(id).state.starts.map { it.id })
            } finally {
                app.unregisterReceiver(screen)
            }
        }
        await { current() == null }
    }

    @Test fun offlineRecovery() = runBlocking {
        val phase = InstrumentationRegistry.getArguments().getString("voiceCold")
        check(phase == null || phase == "prepare" || phase == "verify")
        if (phase == "verify") {
            check(app.packageName != "com.yangxia.app")
            val repo = YangXiaRepository(app)
            val login = checkNotNull(repo.tokenStore.loadCredentials())
            check(login.token.startsWith(prefix) && login.token.removePrefix(prefix).toInt() != Process.myPid())
            check(login.serverUrl.startsWith("http://127.0.0.1:") && login.sessionId == "voice-session")
            check(repo.db.profileDao().listAll().map { it.profileId } == listOf(id))
            check(repo.checkpointStore.load()?.record?.startEventId == startId)
            try {
                repo.restoreCredentials()
                val folder = app.noBackupFilesDir.resolve("training-voice-v1").resolve(checkNotNull(login.voiceScope(id)).key)
                val remaining = checkNotNull(folder.listFiles())
                assertEquals(1, remaining.count { it.extension == "wav" })
                assertFalse(remaining.any { it.extension == "part" || it.name == "pending.json" })
                ActivityScenario.launch(ComponentActivity::class.java).use { verifyOffline(repo) }
            } finally {
                cleanup(repo)
            }
        } else {
            exercise(leaveForColdStart = phase == "prepare") { repo, server, row ->
                start(repo, row)
                val start = windowStart(bus.state.value)
                // 让原课真实走到「常见错误」。不直接改断点或伪造音轨已播放的位置。
                await(42_000) { it.voiceState == "playing" && it.elapsedSec >= start + 35.5 }
                bus.togglePause(app)
                await { it.voiceState == "paused" && it.status == WorkoutPhaseStatus.PAUSED }
                assertTrue(bus.state.value.elapsedSec < start + 39.5)
                stopService()
                if (phase == "prepare") {
                    // 模拟写入中强停。不改有效索引，重启后须能凭原副本继续，并清走无引用文件。
                    val login = checkNotNull(repo.tokenStore.loadCredentials())
                    val folder = app.noBackupFilesDir.resolve("training-voice-v1").resolve(checkNotNull(login.voiceScope(id)).key)
                    val wav = checkNotNull(folder.listFiles()).single { it.extension == "wav" }
                    wav.copyTo(folder.resolve("receiving-cold.part"))
                    wav.copyTo(folder.resolve("0".repeat(64) + ".wav"))
                    folder.resolve("pending.json").writeText("[]")
                } else {
                    server.close()
                    verifyOffline(repo)
                }
            }
        }
    }

    private suspend fun verifyOffline(repo: YangXiaRepository) {
        val saved = checkNotNull(repo.checkpointStore.load())
        val pin = checkNotNull(saved.progress.voicePin)
        check(saved.canResume && saved.progress.voiceWasActive)
        check(repo.stillPlayable(id, saved.record.courseRecordId, saved.record.courseSnapshotHash, startId))
        inst.runOnMainSync { bus.startWorkout(app, saved.toResumeStartPayload(prefs)) }
        await { it.status == WorkoutPhaseStatus.PAUSED && foreground() }
        val start = windowStart(bus.state.value)
        delay(350)
        assertFalse(bus.state.value.narrating)
        assertEquals(saved.progress.elapsedSec, bus.state.value.elapsedSec, 0.0)
        assertEquals(saved.progress.sets, bus.state.value.sets)
        bus.togglePause(app)
        await { it.voiceState == "waiting" && !it.narrating }
        await { it.voiceState == "playing" }
        assertEquals(pin, bus.state.value.voicePin)
        assertTrue(bus.state.value.elapsedSec - start in 40.0..40.8)
        await(14_000) { it.voiceState == "finished" && !it.narrating }
        val finished = bus.state.value.elapsedSec - start
        assertTrue("口播结束必须在原课最后一秒，实际为 $finished 秒", finished in 49.0..<50.0)
        assertEquals(listOf(startId), repo.requireDay(id).state.starts.map { it.id })
        assertEquals(saved.progress.sets, bus.state.value.sets)
        assertTrue(repo.db.pendingSessionDao().listAll().isEmpty())
    }

    private suspend fun exercise(
        bound: Boolean = false,
        leaveForColdStart: Boolean = false,
        run: suspend (YangXiaRepository, VoiceFixture, CachedCourseEntity) -> Unit,
    ) {
        val repo = YangXiaRepository(app)
        check(repo.isEmptyFixture() && !repo.httpTrust.state.value.remembered && repo.checkpointStore.load() == null) { "请在空白隔离包中验证" }
        val original = repo.prefsStore.prefsFlow.first()
        var kept = false
        try {
            ActivityScenario.launch(ComponentActivity::class.java).use {
                val row = voiceRow(repo, id)
                VoiceFixture(row).use { server ->
                    val login = AuthCredentials(server.baseUrl, prefix + Process.myPid(),
                        if (bound) "mobile_bound" else "mobile_account", if (bound) id else null,
                        if (bound) "样例" else null, if (bound) null else "测试", sessionId = "voice-session").verified(id)
                    repo.tokenStore.saveCredentials(login)
                    repo.prefsStore.update { prefs.copy(activeProfileId = id) }
                    repo.db.profileDao().upsert(CachedProfileEntity(id, "样例", "a18", "18-39岁-居家版",
                        true, false, null, null, "t"))
                    repo.db.courseDao().upsertAll(listOf(row))
                    repo.prefsStore.setLookOk(id, true)
                    val started = Start(startId, row.courseRecordId, row.batchId, row.variant, row.half, row.part, row.parts)
                    val state = blankDay().copy(starts = listOf(started))
                    repo.db.dayDao().store(dayFixture(id, "a18", login.owner(id), state).cache)
                    server.download(repo)
                    run(repo, server, row)
                    kept = leaveForColdStart
                }
            }
        } finally {
            if (kept) repo.quickJsProvider.close() else cleanup(repo)
            repo.prefsStore.update { original }
        }
    }

    private suspend fun start(
        repo: YangXiaRepository, row: CachedCourseEntity, device: DevicePrefs = prefs, expected: String = "playing",
    ) {
        val (envelope, raw, plan) = repo.buildPlanForCachedCourse(row, device, null)
        val payload = WorkoutPlaybackBus.StartPayload(id, "样例", row.courseRecordId, row.snapshotHash,
            envelope.course, raw, plan, deviceVoiceVol = device.voiceVol, deviceCueVol = device.cueVol,
            deviceBreathVol = device.breathVol, forceOfflineVoice = device.forceOfflineVoice, vibrate = false,
            startEventId = startId, originalOwner = repo.requireDay(id).cache.owner, originalTimezone = "Asia/Shanghai")
        inst.runOnMainSync { bus.startWorkout(app, payload) }
        await { it.status == WorkoutPhaseStatus.PLAYING && it.elapsedSec > 0.2 && (expected != "playing" || it.voicePin != null) }
        val target = plan.timeline.stages.indexOfFirst { it.id == "ex-0-explain" }
        check(target >= 0)
        val delta = target - LiveViewMath.stageIndexAt(plan.timeline, bus.state.value.elapsedSec)
        if (delta != 0) bus.jumpStage(app, delta)
        await { it.voiceState == expected && it.elapsedSec > windowStart(it) + 0.25 }
        assertEquals(expected == "playing", bus.state.value.narrating)
        assertEquals(expected == "playing", bus.state.value.voicePin != null)
    }

    private fun windowStart(state: WorkoutSessionState) = checkNotNull(state.plan).timeline.events
        .first { it.phaseGroup == "ex-0-explain" }.time

    private suspend fun await(timeout: Long = 10_000, condition: (WorkoutSessionState) -> Boolean) {
        val until = android.os.SystemClock.elapsedRealtime() + timeout
        while (!condition(bus.state.value)) {
            val st = bus.state.value
            check(android.os.SystemClock.elapsedRealtime() < until) {
                "等待播放状态超时，当前为 ${st.status}，声音 ${st.voiceState}，进度 ${st.elapsedSec} 秒"
            }
            delay(25)
        }
    }

    @Suppress("DEPRECATION")
    private fun foreground() = app.getSystemService(ActivityManager::class.java).getRunningServices(100)
        .any { it.service.className == WorkoutPlaybackService::class.java.name && it.foreground }

    private suspend fun stopService() {
        app.stopService(Intent(app, WorkoutPlaybackService::class.java))
        withTimeout(3_000) { while (foreground()) delay(25) }
        inst.waitForIdleSync()
        inst.runOnMainSync { bus.resetToIdle() }
    }

    private suspend fun cleanup(repo: YangXiaRepository) {
        stopService()
        repo.checkpointStore.clear(startId)
        repo.clearFixture()
        repo.quickJsProvider.close()
    }
}
