package com.yangxia.app

import com.yangxia.app.day.SeniorPolicy
import com.yangxia.app.player.CoachingDto
import com.yangxia.app.player.CourseBlockDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.EventViewDto
import com.yangxia.app.player.RepDto
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.TimelineDto
import com.yangxia.app.player.TimelineEventDto
import com.yangxia.app.service.PlayedSets
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.storage.WorkoutCheckpointStore
import com.yangxia.app.storage.WorkoutProgressCheckpoint
import com.yangxia.app.storage.WorkoutSessionRecord
import com.yangxia.app.ui.screens.SeniorCheck
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class WorkoutCheckpointStoreTest {
    private fun tempDir(): File = Files.createTempDirectory("yangxia-ckpt-test").toFile()

    private fun fixtureCourse(age: String = "a65"): CourseDto = CourseDto(
        id = "c-1",
        name = "椅子辅助测试课",
        age = age,
        coaching = CoachingDto(floor = "pluck"),
        blocks = listOf(CourseBlockDto(items = listOf(CourseItemDto(exercise = "squat", name = "深蹲", sets = 2)))),
    )

    private fun sampleRecord(startId: String = "start-1", age: String = "a65"): WorkoutSessionRecord {
        val course = fixtureCourse(age)
        val plan = PlayerPlanResultDto(
            course = course,
            effectiveSettings = PlaybackSettingsDto(breathAfter = "pluck", breathVolume = 60),
            floor = "pluck",
            timeline = TimelineDto(
                events = listOf(
                    TimelineEventDto(time = 1.0, cueType = "rep", isSetFinalRep = true, itemIndex = 0),
                    TimelineEventDto(time = 5.0, cueType = "rep", isSetFinalRep = true, itemIndex = 0),
                ),
                totalDuration = 10.0,
            ),
            units = listOf("组"),
        )
        return WorkoutSessionRecord(
            startEventId = startId,
            profileId = "profile-a",
            profileCode = "夏测",
            originalOwner = "v1|inst|user|grant-a",
            originalTimezone = "Asia/Shanghai",
            courseRecordId = "rec-1",
            courseSnapshotHash = "hash-1",
            course = course,
            courseJson = """{"id":"c-1"}""",
            plan = plan,
            settings = plan.effectiveSettings,
            startedAtIso = "2026-12-17T06:00:00Z",
            gripText = "握力提示",
            gear = listOf("椅子稳固"),
            initialSupervision = "family",
            revertible = setOf(0),
            forceOfflineVoice = true,
            vibrate = false,
        )
    }

    @Test fun oldTeenCheckpointKeepsTheActualWorkoutWithoutResumingAfterRefresh() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val old = sampleRecord(age = "a13")
            val progress = WorkoutProgressCheckpoint(startEventId = old.startEventId, status = WorkoutProgressCheckpoint.STATUS_PAUSED,
                elapsedSec = 2.0, nextEventIdx = 1, lastEventIndex = 0, playedEventIndices = listOf(0))
            store.saveSession(old, progress)
            val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
            assertFalse(restored.canResume)
            assertThrows(IllegalStateException::class.java) { restored.toResumeStartPayload(DevicePrefs()) }
            val stopped = restored.toCompletedSessionState()
            assertTrue(stopped.early)
            assertEquals(old.startEventId, stopped.startEventId)
            assertEquals(progress.playedEventIndices, stopped.playedEventIndices)
            assertTrue(restored.copy(record = old.copy(teenSafetyVersion = 1)).canResume)
            assertTrue(restored.copy(record = sampleRecord(age = "a18")).canResume)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun resumingAnOldClosingBeatDoesNotRepeatItOrRewriteTheCheckpoint() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val sample = sampleRecord()
            val old = sample.plan.timeline.events.last().copy(
                state = "action", voice = "8，全部完成", voiceTokens = listOf("8", "全部完成"),
                label = "🔔 第 8 次完成", view = EventViewDto(rep = RepDto(8, 8)),
            )
            val events = listOf(sample.plan.timeline.events.first(), old)
            val record = sample.copy(plan = sample.plan.copy(timeline = sample.plan.timeline.copy(events = events)))
            val progress = WorkoutProgressCheckpoint(
                startEventId = record.startEventId, status = WorkoutProgressCheckpoint.STATUS_PAUSED,
                elapsedSec = 5.5, nextEventIdx = 2, lastEventIndex = 1, playedEventIndices = listOf(0, 1),
            )
            store.saveSession(record, progress)
            val resume = checkNotNull(WorkoutCheckpointStore(dir).load()).toResumeStartPayload(DevicePrefs())
            val tl = resume.plan.timeline
            assertEquals("8", tl.events.last().voice)
            assertEquals(listOf("8"), tl.events.last().voiceTokens)
            val cursor = checkNotNull(resume.resume)
            assertEquals(2, cursor.nextEventIdx)
            assertEquals(5.5, cursor.elapsedSec, 0.0)
            assertEquals(setOf(0), cursor.sets.finish(tl.events, 5.5))
            assertEquals(setOf(0, 1), cursor.sets.finish(tl.events, 6.0))
            assertEquals(record, store.load()?.record)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun roundTripPersistsProgressUpdatesAndEnforcesSafetyFloorOnResume() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            assertNull(store.load())

            val record = sampleRecord().copy(shortTimbre = "male")
            val initial = WorkoutProgressCheckpoint(
                startEventId = record.startEventId,
                status = WorkoutProgressCheckpoint.STATUS_PAUSED,
                elapsedSec = 2.5,
                nextEventIdx = 1,
                lastEventIndex = 0,
                playedEventIndices = listOf(0),
                specific = mapOf(1 to "专项热身"),
                standPending = true,
            )
            store.saveSession(record, initial)

            // 其他开练编号的迟到进度不能覆盖当前断点
            store.updateProgress(initial.copy(startEventId = "other-start", elapsedSec = 9.0))
            val loaded1 = checkNotNull(store.load())
            assertEquals(2.5, loaded1.progress.elapsedSec, 0.0001)
            assertTrue(loaded1.progress.standPending)

            // 手动计数随断点保留。不适、握力停播是不可逆的结束，另测。
            store.updateProgressField(record.startEventId) {
                it.copy(
                    manualSets = 2,
                    standBreathingDone = true,
                    standSets = 1,
                    jumped = true,
                    sets = PlayedSets(from = 1, earned = setOf(0)),
                )
            }
            val loaded2 = checkNotNull(store.load())
            assertTrue(loaded2.canResume)
            assertEquals(2, loaded2.progress.manualSets)
            assertTrue(loaded2.progress.reportedSymptoms.isEmpty())

            // 转恢复负载时保持安全下限（breathVolume 低于 15 也会被拉回 15，且保留初始陪护下限）
            val resumePayload = loaded2.toResumeStartPayload(DevicePrefs(breathVol = 0, voiceVol = 80))
            assertEquals("male", resumePayload.shortTimbre)
            val legacy = loaded2.copy(record = loaded2.record.copy(shortTimbre = null))
            assertNull(legacy.toResumeStartPayload(DevicePrefs(shortTimbre = "male")).shortTimbre)
            assertNull(legacy.toResumeStartPayload(DevicePrefs(shortTimbre = "female")).shortTimbre)
            val resume = checkNotNull(resumePayload.resume)
            assertTrue(resume.enforcedSettings.breathVolume >= 15)
            assertEquals("family", resumePayload.supervision)
            assertEquals(setOf(0), resumePayload.revertible)
            assertEquals(2, resume.manualSets)
            assertTrue(resume.standPending)
            assertTrue(resume.standBreathingDone)
            assertEquals(1, resume.standSets)

            // 未完成的暂停断点若因跨日或失权转总结，强制标记 early = true 并附停止原因
            val interruptedCompleted = loaded2.toCompletedSessionState("跨日停止")
            assertEquals(WorkoutPhaseStatus.COMPLETED, interruptedCompleted.status)
            assertTrue(interruptedCompleted.early)
            assertEquals("跨日停止", interruptedCompleted.stopReason)
            assertTrue(interruptedCompleted.reportedSymptoms.isEmpty())

            // 自然播完写入 COMPLETED（early = false）后转总结保持 early = false
            store.updateProgress(
                loaded2.progress.copy(
                    status = WorkoutProgressCheckpoint.STATUS_COMPLETED,
                    elapsedSec = 10.0,
                    endedAtIso = "2026-12-17T06:00:10Z",
                    early = false,
                ),
            )
            val naturalCompleted = checkNotNull(store.load()).toCompletedSessionState("不应覆盖自然完课")
            assertFalse(naturalCompleted.early)

            // 指定其他 startEventId 清理不影响当前记录；指定当前编号则彻底清除
            store.clear("other-start")
            assertNotNull(store.load())
            store.clear(record.startEventId)
            assertNull(store.load())
        } finally {
            dir.deleteRecursively()
        }
    }

    private fun paused(record: WorkoutSessionRecord) = WorkoutSessionState(
        startEventId = record.startEventId, status = WorkoutPhaseStatus.PAUSED,
        originalOwner = record.originalOwner, profileId = record.profileId, courseRecordId = record.courseRecordId,
        courseSnapshotHash = record.courseSnapshotHash,
        startedAtIso = record.startedAtIso, originalTimezone = record.originalTimezone,
        course = record.course, plan = record.plan, supervision = record.initialSupervision,
        elapsedSec = 2.5, playedEventIndices = listOf(0), lastEventIndex = 0,
    )

    @Test
    fun recordedVoiceResumeCarriesOnlyAPinAndNeverStartsAnOldVoiceForALegacyCheckpoint() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord(age = "a18")
            val state = paused(record).copy(voicePin = "private-version", voiceState = "paused")
            store.saveSession(record, state.checkpoint(1))
            val restored = checkNotNull(store.load()?.toResumeStartPayload(DevicePrefs())?.resume)
            assertEquals("private-version", restored.voicePin)
            assertTrue(restored.voiceWasActive)
            assertEquals(state.elapsedSec, restored.elapsedSec, 0.0)
            assertEquals(1, restored.nextEventIdx)
            assertEquals(state.playedEventIndices, restored.playedEventIndices)
            assertEquals(state.sets, restored.sets)
            val progress = File(dir, "workout_progress.json")
            val oldFormat = progress.readText().replace(",\"voicePin\":\"private-version\"", "")
                .replace(",\"voiceWasActive\":true", "")
            progress.writeText(oldFormat)
            val legacy = checkNotNull(store.load()?.toResumeStartPayload(DevicePrefs())?.resume)
            assertNull(legacy.voicePin)
            assertFalse(legacy.voiceWasActive)
            val finished = state.finished(early = true).checkpoint(1)
            assertNull(finished.voicePin)
            assertFalse(finished.voiceWasActive)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun manualRecheckCommitsOnlyCurrentConfirmedChoiceBeforeStandCountingOrPlayback() {
        val dir = tempDir()
        try {
            val record = sampleRecord().copy(initialSupervision = "solo")
            val state = paused(record).copy(standPending = true, standRecheck = 1)
            val store = WorkoutCheckpointStore(dir)
            store.saveSession(record, state.checkpoint(1))
            fun cold() = checkNotNull(WorkoutCheckpointStore(dir).load()).toResumeStartPayload(DevicePrefs())
            val check = SeniorCheck(SeniorPolicy(false, true))
            val save = { mode: String -> store.retainSupervision(state, mode) }
            check.choose("solo")
            repeat(3) { check.toggle(it) }
            assertFalse(check.retain(check.capture()) { error("独练还差一项确认") })
            check.choose("family")
            val stale = check.capture()
            check.choose(null)
            check.choose("family")
            assertFalse(check.retain(stale, save))
            assertEquals("solo", cold().supervision)
            val obstruction = File(dir, "workout_progress.json.tmp")
            assertTrue(obstruction.mkdir())
            assertFalse(check.retain(check.capture(), save))
            assertTrue(check.policy!!.allows("solo"))
            assertEquals("solo", cold().supervision)
            assertTrue(obstruction.delete())
            assertTrue(check.retain(check.capture(), save))
            check.choose(null)
            assertFalse(check.ready)
            assertFalse(check.policy!!.allows("accompanied"))
            assertEquals("family", cold().supervision)
            assertFalse(store.retainSupervision(state, "accompanied"))
            assertFalse(store.retainSupervision(state.copy(courseSnapshotHash = "other"), "family"))
            // 未点开始播放就再次退出。旧帧、呼吸完成和逐组确认均不得冲掉陪护下限。
            val progress = state.copy(standBreathingDone = true, standSets = 1)
            assertTrue(store.updateProgress(progress.checkpoint(1)))
            val resumed = cold()
            assertEquals("family", resumed.supervision)
            assertTrue(checkNotNull(resumed.resume).standPending)
            assertTrue(checkNotNull(resumed.resume).standBreathingDone)
            assertEquals(1, checkNotNull(resumed.resume).standSets)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun balanceAndStretchTighteningReachTheSameSessionAndFailClosedWhenStorageIsUnavailable() {
        val dir = tempDir()
        try {
            val record = sampleRecord().copy(initialSupervision = "solo")
            val completed = paused(record).finished(early = false)
            val store = WorkoutCheckpointStore(dir)
            store.saveSession(record, completed.checkpoint(1))
            assertTrue(store.retainSupervision(completed, "accompanied"))
            assertFalse(store.retainSupervision(completed, "solo"))
            val summary = checkNotNull(WorkoutCheckpointStore(dir).load()).toCompletedSessionState()
            assertEquals("accompanied", summary.supervision)
            store.clear(record.startEventId)
            fun proof() = WorkoutCheckpointStore(dir).completedSupervision(record.profileId, record.originalOwner,
                record.startEventId, record.courseRecordId, record.courseSnapshotHash)
            fun confirm(mode: String, owner: String = record.originalOwner) =
                store.retainCompletedSupervision(record.profileId, owner, record.startEventId, record.courseRecordId,
                    record.courseSnapshotHash, mode)
            assertEquals("accompanied", proof())
            assertFalse(confirm("family", "other"))
            assertFalse(confirm("solo"))
            val obstruction = File(dir, "workout_supervision.json.tmp")
            assertTrue(obstruction.mkdir())
            assertFalse(confirm("family"))
            assertEquals("accompanied", proof())
            assertTrue(obstruction.delete())
            assertTrue(confirm("family"))
            assertEquals("family", proof())
            store.saveSession(record, completed.checkpoint(1))
            store.clear(record.startEventId)
            assertFalse(confirm("accompanied"))
            assertFalse(confirm("solo"))
            assertEquals("family", proof())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun symptomsPreventEvenAPausedCheckpointFromResuming() {
        val dir = tempDir()
        try {
            val record = sampleRecord()
            val store = WorkoutCheckpointStore(dir)
            val initial = paused(record).checkpoint(1)
            for (label in listOf("头晕", "疼痛", "胸闷")) {
                store.saveSession(record, initial.copy(reportedSymptoms = setOf(label)))
                store.updateProgress(initial)
                val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
                assertFalse(restored.canResume)
                assertThrows(IllegalStateException::class.java) { restored.toResumeStartPayload(DevicePrefs()) }
                val summary = restored.toCompletedSessionState()
                assertTrue(summary.early)
                assertEquals(setOf(label), summary.reportedSymptoms)
                store.clear(record.startEventId)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun failedForcedSummaryCannotResumeAfterEligibilityChangesAgain() {
        val dir = tempDir()
        try {
            val record = sampleRecord()
            val store = WorkoutCheckpointStore(dir)
            val progress = paused(record).checkpoint(1)
            for (byField in listOf(false, true)) {
                store.saveSession(record, progress)
                val obstruction = File(dir, "workout_progress.json.tmp")
                assertTrue(obstruction.mkdir())
                val forced = progress.copy(status = WorkoutProgressCheckpoint.STATUS_COMPLETED,
                    early = true, stopReason = "当前无法继续")
                val result = if (byField) store.updateProgressField(record.startEventId) { forced }
                    else store.updateProgress(forced)
                assertFalse(result)
                assertTrue(obstruction.delete())
                val cold = checkNotNull(WorkoutCheckpointStore(dir).load())
                assertFalse(cold.canResume)
                assertThrows(IllegalStateException::class.java) { cold.toResumeStartPayload(DevicePrefs()) }
                val summary = cold.toCompletedSessionState()
                assertTrue(summary.early && !summary.gripStopped)
                assertNull(summary.endedAtIso)
                assertEquals(progress.playedEventIndices, summary.playedEventIndices)
                store.clear(record.startEventId)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun failedNaturalAndEarlyFinishesSealTheLastPauseWithoutInventingGripOrEndTime() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord(age = "a18")
            val state = paused(record)
            for (early in listOf(false, true)) {
                store.saveSession(record, state.checkpoint(1))
                val obstruction = File(dir, "workout_progress.json.tmp")
                assertTrue(obstruction.mkdir())
                val finished = state.finished(early)
                val stopped = finished.saveFinish(store, 2)
                assertTrue(stopped.early && !stopped.gripStopped)
                assertNotNull(stopped.stopReason)
                assertEquals(finished.endedAtIso, stopped.endedAtIso)
                assertTrue(obstruction.delete())
                val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
                assertFalse(restored.canResume)
                val summary = restored.toCompletedSessionState()
                assertTrue(summary.early && !summary.gripStopped)
                assertNull(summary.endedAtIso)
                assertNotNull(summary.stopReason)
                assertEquals(state.playedEventIndices, summary.playedEventIndices)
                store.updateProgress(state.checkpoint(1))
                assertFalse(checkNotNull(store.load()).canResume)
                store.clear(record.startEventId)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun repeatedResumeAndSummaryRetainTightestSupervisionEvenAfterLatePause() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord().copy(initialSupervision = "solo")
            val state = paused(record)
            val initial = state.checkpoint(1)
            fun cold() = checkNotNull(WorkoutCheckpointStore(dir).load())
            store.saveSession(record, initial)
            assertEquals("solo", cold().toResumeStartPayload(DevicePrefs()).supervision)
            for (mode in listOf("accompanied", "family")) {
                val stricter = state.copy(supervision = mode)
                assertTrue(store.updateProgress(stricter.checkpoint(1)))
                assertTrue(store.updateProgress(initial))
                val resumed = cold().toResumeStartPayload(DevicePrefs())
                assertEquals(mode, resumed.supervision)
                assertEquals(mode, cold().toCompletedSessionState().supervision)
                val policy = SeniorPolicy(false, true).retaining(resumed.supervision)
                assertFalse(policy.allows("solo"))
                assertEquals(mode == "accompanied", policy.allows("accompanied"))
            }
            store.updateProgress(state.finished(early = false).checkpoint(1))
            assertEquals("family", cold().toCompletedSessionState().supervision)
            assertFalse(cold().canResume)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun stretchingUsesMatchingCompletionOnlyAndKeepsVerifiedSolo() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val policy = SeniorPolicy(false, true)
            for (mode in listOf("solo", "accompanied", "family", null, "unknown")) {
                val record = sampleRecord(startId = "start-$mode").copy(initialSupervision = "solo")
                val completed = paused(record).copy(supervision = mode).finished(early = false)
                store.saveSession(record, completed.checkpoint(1))
                store.clear(record.startEventId)
                val restarted = WorkoutCheckpointStore(dir)
                assertNull(restarted.load())
                fun read(profile: String = record.profileId, owner: String = record.originalOwner,
                    start: String = record.startEventId, course: String = record.courseRecordId,
                    hash: String = record.courseSnapshotHash) = restarted.completedSupervision(profile, owner, start, course, hash)
                val retained = policy.retaining(record.initialSupervision).retaining(read())
                assertEquals(mode == "solo", retained.allows("solo"))
                assertEquals(mode == "solo" || mode == "accompanied", retained.allows("accompanied"))
                assertTrue(retained.allows("family"))
                assertNull(read(profile = "other"))
                assertNull(read(owner = "other"))
                assertNull(read(start = "other"))
                assertNull(read(course = "other"))
                assertNull(read(hash = "other"))
                store.clear()
                assertNull(read())
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun missingEndCannotBecomeNaturalCompletionOrAuthorizeMoreTraining() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord().copy(initialSupervision = "solo")
            val old = paused(record).checkpoint(1).copy(
                status = WorkoutProgressCheckpoint.STATUS_COMPLETED, elapsedSec = 10.0, supervision = null,
            )
            store.saveSession(record, old)
            val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
            val summary = restored.toCompletedSessionState()
            assertFalse(restored.canResume)
            assertTrue(summary.early)
            assertEquals("family", summary.supervision)
            assertTrue(summary.stopReason.orEmpty().contains("无法核对原结束时间"))
            assertNull(summary.endedAtIso)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun gripStopCommitsTogetherAndFailedWritesSealTheOldPause() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord(age = "a18")
            val state = paused(record)
            val stopped = state.finished(early = true).copy(gripStopped = true)
            for (failed in listOf(false, true)) {
                store.saveSession(record, state.checkpoint(1))
                assertFalse(store.finish(stopped.copy(originalOwner = "other")))
                assertTrue(checkNotNull(store.load()).canResume)
                val obstruction = File(dir, "workout_progress.json.tmp")
                if (failed) assertTrue(obstruction.mkdir())
                assertEquals(!failed, store.finish(stopped))
                if (failed) assertTrue(obstruction.delete())
                val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
                assertFalse(restored.canResume)
                assertEquals(WorkoutProgressCheckpoint.STATUS_COMPLETED, restored.progress.status)
                assertTrue(restored.progress.early && restored.progress.gripStopped)
                assertEquals(state.playedEventIndices, restored.progress.playedEventIndices)
                assertEquals(if (failed) null else stopped.endedAtIso, restored.progress.endedAtIso)
                assertFalse(store.finish(stopped))
                store.updateProgress(state.checkpoint(1))
                assertFalse(checkNotNull(store.load()).canResume)
                store.clear(record.startEventId)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun standConfirmationAndUndoDoNotCountAsAutomaticSetsOrClearPendingReview() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord()
            val manual = paused(record).copy(
                elapsedSec = 0.0, lastEventIndex = -1, playedEventIndices = emptyList(), standPending = true,
            )
            store.saveSession(record, manual.checkpoint(0))
            for (count in listOf(1, 2, 1, 0)) {
                store.updateProgress(manual.copy(standBreathingDone = true, standSets = count).checkpoint(0))
                val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
                val resume = checkNotNull(restored.toResumeStartPayload(DevicePrefs()).resume)
                assertTrue(resume.standBreathingDone && resume.standPending)
                assertEquals(count, resume.standSets)
                assertEquals(0, resume.manualSets)
                assertTrue(resume.playedEventIndices.isEmpty() && resume.sets.earned.isEmpty())
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun legacyGripStopCannotReturnToPlayerOrReopenManualWork() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord(age = "a18")
            val state = paused(record)
            for (status in listOf(WorkoutProgressCheckpoint.STATUS_PAUSED, WorkoutProgressCheckpoint.STATUS_COMPLETED)) {
                store.saveSession(record, state.checkpoint(1).copy(status = status, gripStopped = true))
                val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
                assertFalse(restored.canResume)
                assertThrows(IllegalStateException::class.java) { restored.toResumeStartPayload(DevicePrefs()) }
                val summary = restored.toCompletedSessionState()
                assertTrue(summary.early && summary.gripStopped)
                assertNotNull(summary.stopReason)
                assertNull(summary.endedAtIso)
                assertEquals(WorkoutPhaseStatus.COMPLETED, summary.status)
                store.clear(record.startEventId)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun naturalEarlyAndGripEndsKeepActualInstantAcrossMidnightAndRepeatedRestores() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val ended = Instant.parse("2026-12-17T15:59:58Z")
            val later = Instant.parse("2026-12-17T16:00:01Z")
            for ((early, grip) in listOf(false to false, true to false, true to true)) {
                val record = sampleRecord(age = "a18").copy(startedAtIso = "2026-12-17T15:59:47Z")
                val st = paused(record)
                val initial = st.checkpoint(1)
                store.saveSession(record, initial)
                val stopped = st.finished(early, ended).copy(gripStopped = grip)
                assertTrue(store.updateProgressField(record.startEventId) { stopped.checkpoint(it.nextEventIdx) })
                // 迟到的旧暂停指令和第二次结束都不能推迟结束时刻。
                store.updateProgress(initial)
                store.updateProgress(stopped.checkpoint(1).copy(endedAtIso = later.toString()))
                val restored = checkNotNull(WorkoutCheckpointStore(dir).load())
                assertFalse(restored.canResume)
                val summary = restored.toCompletedSessionState()
                assertEquals(early, summary.early)
                assertEquals(grip, summary.gripStopped)
                assertEquals(ended.toString(), summary.endedAtIso)
                assertEquals(ended.toString(), summary.finished(true, later).endedAtIso)
                assertNull(summary.previousTrainingDate(ended))
                assertEquals("2026-12-17", summary.previousTrainingDate(later))
                assertNull(summary.copy(originalTimezone = "").previousTrainingDate(later))
                store.clear(record.startEventId)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun lateSymptomCannotAttachToAnotherOwnerOrProfileWithSameStartId() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord()
            store.saveSession(record, paused(record).finished(early = true).checkpoint(1))
            fun supplement(profile: String, owner: String) =
                store.updateProgressField(record.startEventId, profile, owner) {
                    it.copy(reportedSymptoms = it.reportedSymptoms + "头晕")
                }
            assertFalse(supplement("other", record.originalOwner))
            assertFalse(supplement(record.profileId, "other"))
            assertTrue(checkNotNull(store.load()).progress.reportedSymptoms.isEmpty())
            assertTrue(supplement(record.profileId, record.originalOwner))
            assertEquals(setOf("头晕"), checkNotNull(WorkoutCheckpointStore(dir).load()).progress.reportedSymptoms)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun queueMarkerIsScopedDurableAndMonotonicAndWriteFailuresReachCaller() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord()
            val initial = paused(record).finished(early = false).checkpoint(1)
            store.saveSession(record, initial)
            fun mark(profile: String = record.profileId, owner: String = record.originalOwner,
                id: String = record.startEventId) = store.markSessionQueued(profile, owner, id)
            fun read() = checkNotNull(WorkoutCheckpointStore(dir).load()).progress
            mark(profile = "other")
            mark(owner = "other")
            mark(id = "other")
            assertFalse(read().sessionQueued)
            val obstruction = File(dir, "workout_progress.json.tmp")
            assertTrue(obstruction.mkdir())
            assertThrows(IOException::class.java) { mark() }
            assertFalse(read().sessionQueued)
            assertTrue(obstruction.delete())
            mark()
            assertTrue(read().sessionQueued)
            store.updateProgressField(record.startEventId) { it.copy(reportedSymptoms = setOf("头晕")) }
            store.updateProgress(initial)
            store.saveSession(record, initial)
            assertTrue(read().sessionQueued)
            assertEquals(setOf("头晕"), read().reportedSymptoms)
            store.saveSession(record.copy(originalOwner = "other"), initial)
            assertFalse(read().sessionQueued)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun corruptedCheckpointIsCleanedUpAutomatically() {
        val dir = tempDir()
        try {
            val store = WorkoutCheckpointStore(dir)
            val record = sampleRecord()
            store.saveSession(
                record,
                WorkoutProgressCheckpoint(
                    startEventId = record.startEventId,
                    status = WorkoutProgressCheckpoint.STATUS_PAUSED,
                    elapsedSec = 1.0,
                    nextEventIdx = 0,
                    lastEventIndex = -1,
                    playedEventIndices = emptyList(),
                ),
            )
            File(dir, "workout_progress.json").writeText("{broken-json")
            assertNull(store.load())
            assertFalse(File(dir, "workout_session.json").exists())
            assertFalse(File(dir, "workout_progress.json").exists())
        } finally {
            dir.deleteRecursively()
        }
    }
}
