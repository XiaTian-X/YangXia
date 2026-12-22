package com.yangxia.app.ui

import com.yangxia.app.data.SaveResult
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.PendingSessionEntity
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId

/** 只说明原开练时刻。是否能播放和继续由原有当天规则核对。 */
internal data class PracticeTime(val start: LocalDateTime, val today: LocalDate) {
    val day: LocalDate get() = start.toLocalDate()
    val slot: String get() = "$day ${start.toLocalTime().withNano(0).withSecond(0)}"
    val heading: String get() = when {
        day == today -> "$slot 开练"
        day > today -> "原训练日 $slot · 请核对手机时间"
        else -> "原训练日 $slot${if (day == today.minusDays(1)) "（昨天）" else ""}\n今天 $today"
    }
}

internal fun practiceTime(startedAt: String, timezone: String, now: Instant = Instant.now()): PracticeTime? =
    runCatching {
        val zone = ZoneId.of(timezone)
        PracticeTime(Instant.parse(startedAt).atZone(zone).toLocalDateTime(), now.atZone(zone).toLocalDate())
    }.getOrNull()

internal fun WorkoutSessionState.receipt(result: SaveResult): String {
    val part = course?.coaching?.part?.takeIf { it.of > 1 }?.n
    val status = result.message(part)
    // 撤回后不要补出本次开练的具体时间或课程信息。
    if (result == SaveResult.WITHDRAWN) return "$status。请回原档案核对授权，保留这台手机上的记录。"
    val time = practiceTime(startedAtIso, originalTimezone)
    val whenStarted = time?.let { "原训练日 ${it.slot}" } ?: "原训练日期待核对"
    val next = if (result == SaveResult.PENDING) "。请用原手机联网同步，不用重记。" else ""
    return "$whenStarted\n$status$next"
}

/** 待传表没有保存原时区。仅按当前已核实的档案时区显示，不读练习备注或健康内容。 */
internal fun PendingSessionEntity.practiceLabel(timezone: String, courses: List<CachedCourseEntity>): String {
    val time = practiceTime(startedAt, timezone)?.slot ?: "开练时间待核对"
    val row = courses.singleOrNull {
        it.profileId == profileId && it.courseRecordId == courseRecordId && it.courseId == courseId &&
            it.snapshotHash.isNotBlank() && it.snapshotHash == courseSnapshotHash
    } ?: return time
    return listOfNotNull(time, row.courseName.takeIf(String::isNotBlank),
        if (row.parts > 1) "第 ${row.part} 部分" else null).joinToString(" · ")
}
