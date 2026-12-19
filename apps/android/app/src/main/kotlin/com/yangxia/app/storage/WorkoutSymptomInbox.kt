package com.yangxia.app.storage

import android.content.Context
import android.os.SystemClock
import com.yangxia.app.day.DayEvent
import com.yangxia.app.day.Symptoms
import com.yangxia.app.day.dayJson
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import java.time.Instant
import java.time.ZoneId
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString

/** 按下不适到 Room 接手之间的短暂留存。只记录停止信号，不落盘总结草稿或凭据。 */
@Serializable
internal data class WorkoutSymptomReport(
    val id: String,
    val profileId: String,
    val owner: String,
    val startId: String,
    val timezone: String,
    val label: String,
    val reportedAt: Long,
    val elapsed: Long,
) {
    fun pending(cache: DayCache?): PendingDay? {
        val own = cache?.takeIf { it.owner == owner && it.profileId == profileId }
        // 用点选时刻，不能用恢复应用的时刻。换绑或设备重启后不套用新身份的时钟。
        val time = if (own != null && elapsed >= own.elapsedAtSync && SystemClock.elapsedRealtime() >= elapsed)
            own.syncedAt + (elapsed - own.elapsedAtSync) else reportedAt
        val zone = listOfNotNull(own?.timezone, timezone).firstNotNullOfOrNull {
            runCatching { ZoneId.of(it) }.getOrNull()
        } ?: return null
        val date = Instant.ofEpochMilli(time).atZone(zone).toLocalDate().toString()
        val symptoms = Symptoms(label == "疼痛", label == "头晕", label == "胸闷")
        require(symptoms.any)
        val event = DayEvent(date, symptoms, id = id, decision = "今天不练")
        return PendingDay(id, profileId, owner, event.wire().toString(), reportedAt, offline = true)
    }
}

internal class WorkoutSymptomInbox(context: Context) {
    private val prefs = context.getSharedPreferences(NAME, Context.MODE_PRIVATE)

    // 不能等异步队列或网络。每条独立编号，清理上一条不会覆盖同时新报的另一项。
    fun prepare(session: WorkoutSessionState, label: String): WorkoutSymptomReport {
        val owner = checkNotNull(session.originalOwner)
        require(session.status == WorkoutPhaseStatus.COMPLETED && label in setOf("疼痛", "头晕", "胸闷"))
        require(session.profileId.isNotBlank() && owner.isNotBlank() && session.startEventId.isNotBlank() && session.courseRecordId.isNotBlank())
        return WorkoutSymptomReport(UUID.randomUUID().toString(), session.profileId, owner, session.startEventId,
            session.originalTimezone, label, System.currentTimeMillis(), SystemClock.elapsedRealtime())
    }

    fun capture(report: WorkoutSymptomReport) {
        check(prefs.edit().putString(report.id, dayJson.encodeToString(report)).commit()) { "未能记下不适，请先停练并重试保存。" }
    }

    /** 调用方持有队列锁。Room 提交后才能删除，两个写入之间退出则核对原编号。 */
    suspend fun transfer(days: DayDao, checkpoints: WorkoutCheckpointStore): Set<Pair<String,String>> {
        val waiting = mutableSetOf<Pair<String,String>>()
        for ((key, raw) in prefs.all) {
            val report = dayJson.decodeFromString<WorkoutSymptomReport>(raw as String)
            check(key == report.id)
            val existing = days.list(report.owner).firstOrNull { it.id == key }
            checkpoints.updateProgressField(report.startId, report.profileId, report.owner) {
                it.copy(reportedSymptoms = it.reportedSymptoms + report.label)
            }
            if (existing == null) {
                val event = report.pending(days.cache(report.profileId))
                if (event == null) {
                    // 旧断点可能没有时区。等原授权重新取回档案时区，保留信号，不能借用其他账号的日期。
                    waiting += report.profileId to report.owner
                    continue
                }
                days.add(event)
            } else check(existing.profileId == report.profileId)
            check(prefs.edit().remove(key).commit()) { "不适已保留，请重新同步。" }
        }
        return waiting
    }

    companion object {
        const val NAME = "workout_symptom_inbox"
    }
}
