package com.yangxia.app.storage

import android.content.Context
import com.yangxia.app.day.SeniorPolicy
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.forPlayback
import com.yangxia.app.service.PlayedSets
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutPlaybackBus
import com.yangxia.app.service.WorkoutSessionState
import java.io.File
import java.nio.charset.StandardCharsets
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

@Serializable
data class WorkoutSessionRecord(
    val version: Int = VERSION,
    val startEventId: String,
    val profileId: String,
    val profileCode: String,
    val originalOwner: String,
    val originalTimezone: String = "",
    val courseRecordId: String,
    val courseSnapshotHash: String,
    val course: CourseDto,
    val courseJson: String,
    val plan: PlayerPlanResultDto,
    val settings: PlaybackSettingsDto,
    val startedAtIso: String,
    val gripText: String? = null,
    val gear: List<String> = emptyList(),
    /** 仅记开练当时的陪护下限（用于 SeniorPolicy.retaining），跨进程恢复播放仍须本人重新选择核对。 */
    val initialSupervision: String? = null,
    val revertible: Set<Int>? = null,
    val forceOfflineVoice: Boolean = false,
    val vibrate: Boolean = true,
    /** 仅标记开练时支持的练前规则。刷新课程不能为旧断点补做核对。 */
    val teenSafetyVersion: Int? = null,
    // 已开练的课保持开练时的短口令，旧断点仍用原应用的基线及系统语音偏好。
    val shortTimbre: String? = null,
    val onlineShortPin: String? = null,
    val sameVoiceTextOnly: Boolean = false,
) {
    companion object {
        const val VERSION = 1
    }
}

@Serializable
data class WorkoutProgressCheckpoint(
    val version: Int = VERSION,
    val startEventId: String,
    /** "PAUSED"（进行中与暂停均按暂停态落盘，进程恢复后不自动出声）或 "COMPLETED"。 */
    val status: String,
    val elapsedSec: Double,
    val nextEventIdx: Int,
    val lastEventIndex: Int,
    val playedEventIndices: List<Int>,
    val early: Boolean = false,
    val gripStopped: Boolean = false,
    val specific: Map<Int, String> = emptyMap(),
    val specificPending: Int? = null,
    val standPending: Boolean = false,
    val stopReason: String? = null,
    val jumped: Boolean = false,
    val sets: PlayedSets = PlayedSets(),
    /** 只保留已触发的不适停止信号，不落盘感受或备注草稿。 */
    val reportedSymptoms: Set<String> = emptySet(),
    val manualSets: Int = 0,
    /** 只存本次已核对的最严陪护下限。不能代替本人恢复时的重新确认。 */
    val supervision: String? = null,
    /** 旧版或中断时没有实际结束时刻。恢复和补存都不能把当前时刻当成结束时刻。 */
    val endedAtIso: String? = null,
    val sessionQueued: Boolean = false,
    /** 仅恢复坐站起提示页，不参与自动组数或陪护核对。 */
    val standBreathingDone: Boolean = false,
    val standSets: Int = 0,
    /** 仅保留开练时的本机录音修订引用。原课时钟和游标是唯一的恢复位置。 */
    val voicePin: String? = null,
    val voiceWasActive: Boolean = false,
    val voiceScriptId: String? = null,
) {
    // 兼容旧版先写握力停播、稍后才异步结束时留下的 PAUSED 断点。
    val canResume get() = status == STATUS_PAUSED && !gripStopped && !early && endedAtIso == null &&
        !sessionQueued && reportedSymptoms.isEmpty()

    companion object {
        const val VERSION = 1
        const val STATUS_PAUSED = "PAUSED"
        const val STATUS_COMPLETED = "COMPLETED"
    }
}

/** 两次核对取较严者，缺失或无法识别的老记录按家人全程在旁处理。 */
internal fun strictestSupervision(first: String?, next: String?): String {
    val policy = SeniorPolicy(familyRequired = false, soloAllowed = true).retaining(first).retaining(next)
    return when {
        policy.familyRequired -> "family"
        policy.soloAllowed -> "solo"
        else -> "accompanied"
    }
}

data class StoredWorkout(
    val record: WorkoutSessionRecord,
    val progress: WorkoutProgressCheckpoint,
) {
    val lacksTeenSafety get() = record.course.age == "a13" && record.teenSafetyVersion != 1
    val canResume get() = progress.canResume && !lacksTeenSafety
    internal val supervision get() = if (record.course.age == "a65")
        strictestSupervision(record.initialSupervision, progress.supervision) else null

    internal fun matches(st: WorkoutSessionState) = record.startEventId == st.startEventId &&
        record.profileId == st.profileId && record.originalOwner == st.originalOwner &&
        record.courseRecordId == st.courseRecordId && record.courseSnapshotHash == st.courseSnapshotHash

    fun toResumeStartPayload(prefs: DevicePrefs): WorkoutPlaybackBus.StartPayload {
        check(canResume) { "本次跟练已结束，不能继续播放。" }
        val merged = record.settings.copy(
            sound = prefs.soundStyle.ifBlank { record.settings.sound },
            voiceVolume = prefs.voiceVol.coerceIn(0, 100),
            soundVolume = prefs.cueVol.coerceIn(0, 100),
            breathVolume = prefs.breathVol.coerceIn(0, 100),
        )
        val enforced = LiveViewMath.enforceSafetyFloor(merged, record.plan.floor)
        return WorkoutPlaybackBus.StartPayload(
            profileId = record.profileId,
            profileCode = record.profileCode,
            courseRecordId = record.courseRecordId,
            courseSnapshotHash = record.courseSnapshotHash,
            course = record.course,
            courseJson = record.courseJson,
            plan = record.plan.forPlayback(),
            deviceVoiceVol = prefs.voiceVol,
            deviceCueVol = prefs.cueVol,
            deviceBreathVol = prefs.breathVol,
            deviceSoundStyle = prefs.soundStyle,
            forceOfflineVoice = prefs.forceOfflineVoice,
            shortTimbre = record.shortTimbre,
            sameVoiceTextOnly = record.sameVoiceTextOnly,
            vibrate = prefs.vibrate,
            startEventId = record.startEventId,
            originalOwner = record.originalOwner,
            gripText = record.gripText,
            gear = record.gear,
            supervision = supervision,
            originalTimezone = record.originalTimezone,
            specific = progress.specific,
            revertible = record.revertible,
            resume = WorkoutPlaybackBus.ResumePayload(
                startedAtIso = record.startedAtIso,
                enforcedSettings = enforced,
                elapsedSec = progress.elapsedSec,
                nextEventIdx = progress.nextEventIdx,
                lastEventIndex = progress.lastEventIndex,
                playedEventIndices = progress.playedEventIndices,
                early = progress.early,
                gripStopped = progress.gripStopped,
                specificPending = progress.specificPending,
                standPending = progress.standPending,
                jumped = progress.jumped,
                sets = progress.sets,
                reportedSymptoms = progress.reportedSymptoms,
                manualSets = progress.manualSets,
                standBreathingDone = progress.standBreathingDone,
                standSets = progress.standSets,
                voicePin = progress.voicePin,
                voiceWasActive = progress.voiceWasActive,
                voiceScriptId = progress.voiceScriptId,
            ),
        )
    }

    fun toCompletedSessionState(defaultStopReason: String? = null): WorkoutSessionState {
        val unknownEnd = progress.endedAtIso == null
        val forcedEarly = progress.status != WorkoutProgressCheckpoint.STATUS_COMPLETED || progress.gripStopped || unknownEnd
        return WorkoutSessionState(
            status = WorkoutPhaseStatus.COMPLETED,
            profileId = record.profileId,
            profileCode = record.profileCode,
            courseRecordId = record.courseRecordId,
            courseSnapshotHash = record.courseSnapshotHash,
            course = record.course,
            courseJson = record.courseJson,
            plan = record.plan,
            settings = record.settings,
            startedAtIso = record.startedAtIso,
            endedAtIso = progress.endedAtIso,
            elapsedSec = progress.elapsedSec,
            lastEventIndex = progress.lastEventIndex,
            playedEventIndices = progress.playedEventIndices,
            startEventId = record.startEventId,
            originalOwner = record.originalOwner,
            early = if (forcedEarly) true else progress.early,
            gripText = record.gripText,
            gear = record.gear,
            specific = progress.specific,
            specificPending = progress.specificPending,
            standPending = progress.standPending,
            supervision = supervision,
            stopReason = progress.stopReason ?: when {
                progress.gripStopped -> "已停播。手动项目不再重开，请按实际完成情况保存。"
                unknownEnd && progress.status == WorkoutProgressCheckpoint.STATUS_COMPLETED ->
                    "无法核对原结束时间，只保留实际已练部分，不算完成本次训练。"
                else -> defaultStopReason
            },
            jumped = progress.jumped,
            sets = progress.sets,
            originalTimezone = record.originalTimezone,
            reportedSymptoms = progress.reportedSymptoms,
            revertible = record.revertible,
            gripStopped = progress.gripStopped,
            manualSets = progress.manualSets,
        )
    }
}

/**
 * 本机跟练断点存储（置于 noBackupFilesDir，不随云备份外传，不改变 Room 数据库结构）。
 * 会话静态快照在开练时写一次，播放进度走轻量原子替换，支持后台进程被系统回收后接回暂停态或未保存总结。
 */
class WorkoutCheckpointStore(private val dir: File) {
    constructor(context: Context) : this(context.applicationContext.noBackupFilesDir)

    private val sessionFile get() = File(dir, SESSION_FILE)
    private val progressFile get() = File(dir, PROGRESS_FILE)
    private val gripStopFile get() = File(dir, GRIP_STOP_FILE)
    private val stoppedFile get() = File(dir, STOPPED_FILE)
    private val supervisionFile get() = File(dir, SUPERVISION_FILE)

    fun saveSession(record: WorkoutSessionRecord, progress: WorkoutProgressCheckpoint) {
        if (record.startEventId.isBlank() || record.originalOwner.isBlank()) return
        require(record.startEventId == progress.startEventId && progress.status in VALID_STATUSES)
        synchronized(lock) {
            runCatching {
                dir.mkdirs()
                val previous = loadLocked()?.takeIf {
                    it.record.startEventId == record.startEventId && it.record.profileId == record.profileId &&
                        it.record.originalOwner == record.originalOwner
                }
                if (previous != null) {
                    writeProgressLocked(previous, progress)
                    return
                }
                writeAtomic(sessionFile, checkpointJson.encodeToString(record))
                writeAtomic(progressFile, checkpointJson.encodeToString(progress))
            }
        }
    }

    /** 旧包已经失效，后续再恢复也不能因为授权恢复或偏好变化临时插入。 */
    internal fun removeShortPin(record: WorkoutSessionRecord) = synchronized(lock) {
        val current = loadLocked()?.record ?: return@synchronized
        if (current.startEventId != record.startEventId || current.profileId != record.profileId ||
            current.originalOwner != record.originalOwner || current.onlineShortPin != record.onlineShortPin) return@synchronized
        runCatching { writeAtomic(sessionFile, checkpointJson.encodeToString(current.copy(onlineShortPin = null))) }
        Unit
    }

    fun updateProgress(progress: WorkoutProgressCheckpoint): Boolean =
        updateProgressField(progress.startEventId) { progress }

    /** 保留握力停播时原有暂停游标，其他正常、提前结束由播放器提供最新游标。 */
    internal fun finish(stopped: WorkoutSessionState, nextEventIdx: Int? = null): Boolean = synchronized(lock) {
        require(stopped.status == WorkoutPhaseStatus.COMPLETED)
        val current = loadLocked() ?: return false
        if (!current.matches(stopped) || !current.canResume) return false
        runCatching {
            writeProgressLocked(current, stopped.checkpoint(nextEventIdx ?: current.progress.nextEventIdx))
        }.isSuccess
    }

    /** 显示坐站起或练后平衡前，先核对是同一份可操作的断点并保存加严的陪护。 */
    internal fun retainSupervision(st: WorkoutSessionState, mode: String): Boolean = synchronized(lock) {
        val current = loadLocked() ?: return false
        val progress = current.progress
        if (!current.matches(st) || current.record.course.age != "a65" ||
            strictestSupervision(current.supervision, mode) != mode ||
            progress.reportedSymptoms.isNotEmpty() || progress.sessionQueued) return false
        val valid = when (st.status) {
            WorkoutPhaseStatus.PAUSED -> current.canResume && st.standPending && progress.standPending
            WorkoutPhaseStatus.COMPLETED -> progress.status == WorkoutProgressCheckpoint.STATUS_COMPLETED &&
                !progress.early && !progress.gripStopped && progress.endedAtIso != null && progress.stopReason == null
            else -> false
        }
        valid && runCatching { writeProgressLocked(current, progress.copy(supervision = mode)) }.isSuccess
    }

    fun updateProgressField(
        startEventId: String,
        profileId: String? = null,
        owner: String? = null,
        transform: (WorkoutProgressCheckpoint) -> WorkoutProgressCheckpoint,
    ): Boolean = synchronized(lock) {
        runCatching {
            val current = loadLocked() ?: return false
            if (current.record.startEventId != startEventId ||
                (profileId != null && current.record.profileId != profileId) ||
                (owner != null && current.record.originalOwner != owner)) return false
            writeProgressLocked(current, transform(current.progress))
            true
        }.getOrDefault(false)
    }

    /** 通知回执可能比最后一个界面更新先到。先落盘，再允许移除同一身份的待传记录。 */
    fun markSessionQueued(profileId: String, owner: String, startEventId: String) {
        synchronized(lock) {
            val current = loadLocked() ?: return
            val record = current.record
            if (record.profileId != profileId || record.originalOwner != owner || record.startEventId != startEventId ||
                current.progress.sessionQueued) return
            val queued = current.progress.copy(sessionQueued = true)
            writeAtomic(progressFile, checkpointJson.encodeToString(queued))
        }
    }

    private fun writeProgressLocked(current: StoredWorkout, next: WorkoutProgressCheckpoint) {
        val previous = current.progress
        require(next.startEventId == previous.startEventId && next.status in VALID_STATUSES)
        // 迟到的暂停帧不能把已结束的练习重新变为可播放，保存中的补报只增不减。
        val base = if (!previous.canResume && next.status == WorkoutProgressCheckpoint.STATUS_PAUSED) previous else next
        val updated = base.copy(
            sessionQueued = previous.sessionQueued || next.sessionQueued,
            endedAtIso = previous.endedAtIso ?: next.endedAtIso,
            early = previous.early || next.early,
            gripStopped = previous.gripStopped || next.gripStopped,
            reportedSymptoms = previous.reportedSymptoms + next.reportedSymptoms,
            supervision = if (current.record.course.age == "a65")
                strictestSupervision(previous.supervision, next.supervision) else null,
        )
        try {
            writeAtomic(progressFile, checkpointJson.encodeToString(updated))
        } catch (e: Exception) {
            // 自然结束、手动停止、过期或失权强制转总结共用同一保护。
            // 新文件写不下时就地封存最后一个可读断点，重开只核对已有进度。
            if (previous.status == WorkoutProgressCheckpoint.STATUS_PAUSED &&
                updated.status == WorkoutProgressCheckpoint.STATUS_COMPLETED) {
                runCatching { replace(if (updated.gripStopped) gripStopFile else stoppedFile, progressFile) }
            }
            throw e
        }
    }

    fun load(): StoredWorkout? = synchronized(lock) {
        val loaded = loadLocked()
        if (loaded == null && (sessionFile.exists() || progressFile.exists() || gripStopFile.exists() || stoppedFile.exists())) {
            deleteQuietly()
        }
        loaded
    }

    fun clear(startEventId: String? = null) {
        synchronized(lock) {
            if (startEventId != null) {
                val current = loadLocked()
                if (current != null && current.record.startEventId != startEventId) return
                if (current != null) rememberSupervisionLocked(current)
            } else {
                runCatching { Files.deleteIfExists(supervisionFile.toPath()) }
                runCatching { Files.deleteIfExists(File(dir, "$SUPERVISION_FILE.tmp").toPath()) }
            }
            deleteQuietly()
        }
    }

    /** 每个归属和档案只保留最近一次完成课的陪护下限，退出登录时一并清理。 */
    @Serializable
    private data class SupervisionReceipt(val key: String, val mode: String)

    private fun digest(vararg fields: String) = DevicePrefsStore.digest(checkpointJson.encodeToString(fields.toList()))

    private fun receiptsLocked(): Map<String, SupervisionReceipt> = runCatching {
        checkpointJson.decodeFromString<Map<String, SupervisionReceipt>>(supervisionFile.readText())
    }.getOrDefault(emptyMap())

    private fun rememberSupervisionLocked(current: StoredWorkout) {
        val (record, progress) = current
        if (record.course.age != "a65" || progress.status != WorkoutProgressCheckpoint.STATUS_COMPLETED ||
            progress.early || progress.gripStopped || progress.reportedSymptoms.isNotEmpty()) return
        runCatching {
            val key = digest(record.startEventId, record.courseRecordId, record.courseSnapshotHash)
            val id = digest(record.profileId, record.originalOwner)
            val entries = receiptsLocked()
            // 迟到的同一开练回执不能冲掉整理时已加严的陪护。
            val previous = entries[id]?.takeIf { it.key == key }
            val mode = strictestSupervision(previous?.mode ?: record.initialSupervision, current.supervision)
            writeAtomic(supervisionFile, checkpointJson.encodeToString(entries + (id to SupervisionReceipt(key, mode))))
        }
    }

    fun completedSupervision(
        profileId: String, owner: String, startEventId: String, courseRecordId: String, snapshotHash: String,
    ): String? = synchronized(lock) {
        receiptsLocked()[digest(profileId, owner)]?.takeIf {
            it.key == digest(startEventId, courseRecordId, snapshotHash)
        }?.mode
    }

    internal fun retainCompletedSupervision(
        profileId: String, owner: String, startEventId: String, courseRecordId: String, snapshotHash: String, mode: String,
    ): Boolean = synchronized(lock) {
        val entries = receiptsLocked()
        val id = digest(profileId, owner)
        val current = entries[id] ?: return false
        if (current.key != digest(startEventId, courseRecordId, snapshotHash) ||
            strictestSupervision(current.mode, mode) != mode) return false
        runCatching {
            writeAtomic(supervisionFile, checkpointJson.encodeToString(entries + (id to current.copy(mode = mode))))
        }.isSuccess
    }

    private fun readSessionLocked(): WorkoutSessionRecord? = runCatching {
        if (!sessionFile.isFile) return null
        val raw = Files.readAllBytes(sessionFile.toPath()).toString(StandardCharsets.UTF_8)
        checkpointJson.decodeFromString<WorkoutSessionRecord>(raw).takeIf {
            it.version == WorkoutSessionRecord.VERSION &&
                it.startEventId.isNotBlank() &&
                it.profileId.isNotBlank() &&
                it.originalOwner.isNotBlank() &&
                it.courseRecordId.isNotBlank()
        }
    }.getOrNull()

    private fun loadLocked(): StoredWorkout? = runCatching {
        val record = readSessionLocked() ?: return null
        val file = when {
            progressFile.isFile -> progressFile
            gripStopFile.isFile -> gripStopFile
            else -> stoppedFile
        }
        if (!file.isFile) return null
        val raw = Files.readAllBytes(file.toPath()).toString(StandardCharsets.UTF_8)
        val progress = checkpointJson.decodeFromString<WorkoutProgressCheckpoint>(raw)
        if (progress.version != WorkoutProgressCheckpoint.VERSION ||
            progress.startEventId != record.startEventId ||
            progress.status !in VALID_STATUSES
        ) {
            return null
        }
        StoredWorkout(record, if (file != progressFile) progress.copy(
            status = WorkoutProgressCheckpoint.STATUS_COMPLETED, early = true, gripStopped = file == gripStopFile,
        ) else progress)
    }.getOrNull()

    private fun writeAtomic(target: File, text: String) {
        val tmp = File(dir, "${target.name}.tmp")
        Files.write(tmp.toPath(), text.toByteArray(StandardCharsets.UTF_8))
        replace(target, tmp)
    }

    private fun replace(target: File, source: File) {
        try {
            Files.move(source.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } catch (_: AtomicMoveNotSupportedException) {
            Files.move(source.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
    }

    private fun deleteQuietly() {
        runCatching { Files.deleteIfExists(progressFile.toPath()) }
        runCatching { Files.deleteIfExists(gripStopFile.toPath()) }
        runCatching { Files.deleteIfExists(stoppedFile.toPath()) }
        runCatching { Files.deleteIfExists(sessionFile.toPath()) }
        runCatching { Files.deleteIfExists(File(dir, "$PROGRESS_FILE.tmp").toPath()) }
        runCatching { Files.deleteIfExists(File(dir, "$SESSION_FILE.tmp").toPath()) }
    }

    companion object {
        private val lock = Any()
        private const val SESSION_FILE = "workout_session.json"
        private const val PROGRESS_FILE = "workout_progress.json"
        private const val GRIP_STOP_FILE = "workout_grip_stopped.json"
        private const val STOPPED_FILE = "workout_stopped.json"
        private const val SUPERVISION_FILE = "workout_supervision.json"
        private val VALID_STATUSES = setOf(
            WorkoutProgressCheckpoint.STATUS_PAUSED,
            WorkoutProgressCheckpoint.STATUS_COMPLETED,
        )

        @OptIn(ExperimentalSerializationApi::class)
        internal val checkpointJson = Json {
            ignoreUnknownKeys = true
            encodeDefaults = true
            explicitNulls = false
        }
    }
}
