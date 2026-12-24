package com.yangxia.app.ui

import com.yangxia.app.data.SaveResult
import com.yangxia.app.day.historyLabel
import com.yangxia.app.day.lessonName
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
    val lesson = course?.lessonName()?.let { "\n${it.label}" }.orEmpty()
    return "$whenStarted$lesson\n$status$next"
}

/** 待传表没有保存原时区。仅按当前已核实的档案时区显示，不读练习备注或健康内容。 */
internal fun PendingSessionEntity.practiceLabel(timezone: String, courses: List<CachedCourseEntity>): String {
    val time = practiceTime(startedAt, timezone)?.slot ?: "开练时间待核对"
    val row = courses.singleOrNull {
        it.profileId == profileId && it.courseRecordId == courseRecordId && it.courseId == courseId &&
            it.snapshotHash.isNotBlank() && it.snapshotHash == courseSnapshotHash
    } ?: return time
    return "$time · ${row.historyLabel()}"
}

/** 只在原「今天」页面定位。保存时不缓存整理、下一部分或下一时段的准入结论。 */
internal data class SavedPractice(
    val receipt: String, val profileId: String, val owner: String, val day: String?,
    val startId: String, val recordId: String, val snapshot: String,
    val next: Int?, val requested: Boolean, val notice: String? = null,
    val result: SaveResult, val unconfirmed: Boolean = false,
) {
    // 原日结论到次日交还给 foldDay。补报未核实、日期不明或时钟异常时不能按普通跨日处理。
    fun appliesTo(date: String) = unconfirmed || result == SaveResult.CLOCK || result == SaveResult.WITHDRAWN ||
        day == null || day >= date

    fun holds(date: String) = appliesTo(date) && (notice != null || unconfirmed || day == null || day > date ||
        result == SaveResult.CLOCK || result == SaveResult.WITHDRAWN)

    fun noticeOn(date: String?): String? = when {
        date == null || unconfirmed || result == SaveResult.CLOCK || result == SaveResult.WITHDRAWN -> notice
        day == null || day > date -> CHECK_PRACTICE_DATE
        day < date -> ORIGINAL_DAY_ONLY
        else -> notice
    }

    // 仅第一次呈现时可以展开本人刚刚要求核对的下一部分。重新进入不重放原选择。
    var presented = false
}

private const val CHECK_PRACTICE_DATE = "请核对手机时间并联网刷新。核实前不继续原课。"
private const val ORIGINAL_DAY_ONLY = "记录仍归原训练日，不继续原课。请核对今天的安排和限制。"

internal fun WorkoutSessionState.savedPractice(
    result: SaveResult, completed: Boolean, requested: Boolean, leftDay: Boolean,
    reported: Boolean, unconfirmed: Boolean, now: Instant = Instant.now(),
): SavedPractice {
    val time = practiceTime(startedAtIso, originalTimezone, now)
    val notice = when {
        result == SaveResult.WITHDRAWN -> null
        unconfirmed -> "补报还需核对，请先停练。今天漏报的在「今天 → 补报今天的情况」补充，往日请到网页「评估与复盘 → 周复盘与个人进度」核对原周。不用重存练习。"
        result == SaveResult.CLOCK -> null // 回执已说明校准办法
        time == null || time.day > time.today -> CHECK_PRACTICE_DATE
        leftDay || time.day != time.today -> ORIGINAL_DAY_ONLY
        reported -> "请先停练，按《安全须知》处理。请核对原训练日的不适记录。"
        stopReason != null -> "本次已停止，先核对今天的限制和待办。"
        !completed -> "只保存实际练习。今天不再开这节课，未计入的组或轮不用补填。"
        else -> null
    }
    return SavedPractice(
        receipt(result), profileId, originalOwner.orEmpty(), time?.day?.toString(),
        startEventId, courseRecordId, courseSnapshotHash,
        course?.coaching?.part?.let { if (it.n < it.of) it.n + 1 else null },
        requested, notice, result, unconfirmed,
    )
}
