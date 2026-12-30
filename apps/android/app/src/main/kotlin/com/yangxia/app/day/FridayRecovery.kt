package com.yangxia.app.day

import java.time.DayOfWeek
import java.time.LocalDate
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import okio.ByteString.Companion.encodeUtf8

/** 只有成品明确给出全部字段才识别这条选修；旧响应没有字段仍按既有活动处理。 */
@Serializable
data class FridayRecoverySpec(
    val id: String = "", val week: Int = 0, val isoDay: Int = 0,
    val start: String = "", val end: String = "", val relaxId: String = "", val seconds: Int = 0,
)

private val friday = FridayRecoverySpec("full-stretch", 2, 5, "20:00", "20:20", "stretch", 720)

// 章节和选修共用同一份原件核对，包含动作次序、分侧、时长、呼吸和原文提醒。
internal const val REST_SEQUENCE = "21ef1b3b84de2d143b8ff09e5058f4792ee8caabc4c47061d336a5bf6a6c0e0f"
internal const val FRIDAY_TITLE = "全身拉伸 · 恢复选修"
internal const val FRIDAY_PRODUCT = "18-39岁-居家版"

internal val Assignment.isFridayRecovery: Boolean
    get() = elective == friday.id && kind == "recovery" && relaxId == friday.relaxId && !half &&
        start == friday.start && end == friday.end && day == null && batchId == null &&
        runCatching { LocalDate.parse(date).dayOfWeek == DayOfWeek.FRIDAY }.getOrDefault(false)

internal fun DayView.ownsFridayRecovery(slot: Assignment): Boolean =
    slot.isFridayRecovery && slot.date == date && slot in state.appointments &&
        state.calendar?.fridayRecoveryOwnerOn == date

/** 本人资格、标准段、培训掌握和原机开始回执由服务器当日核发，不能拿阅读提示或档案管理权代替。 */
internal fun DayView.canUseFridayRecovery(slot: Assignment): Boolean {
    val plan = state.calendar ?: return false
    val start = plan.weekStart ?: return false
    val end = plan.weekEnd ?: return false
    val schedule = spec.schedule ?: return false
    if (!ownsFridayRecovery(slot) || state.pendingActivityStart != null ||
        slot.completed || slot.activityState !in listOf(null, "started") || slot.id in pendingActivityIds ||
        !plan.managed || !plan.pilot || plan.awaitingStart || plan.templateHash.isBlank() ||
        date !in start..end || plan.fridayRecoveryOn != date || cache.blocked != null || reviewRestricted ||
        state.cannotRelax || state.cannotStart || state.halfReminder || state.decision != "照常" ||
        state.starts.isNotEmpty() || state.allowedRelax?.contains(friday.relaxId) == false ||
        state.appointments.any { it.kind != "recovery" || it.relaxId == "ride" } ||
        spec.version != 1 || spec.age != "a18" || spec.venue != "home" || spec.week != friday.week ||
        schedule.fridayRecovery != friday || friday.relaxId !in schedule.recoveries ||
        friday.relaxId in schedule.onTrainingDays || schedule.trainingOptions.any { it.id == friday.relaxId } ||
        schedule.exclusiveGroups.none { friday.relaxId in it && "ride" in it } ||
        spec.relax.singleOrNull { it.id == friday.relaxId }?.seconds != friday.seconds) return false
    val rest = spec.stretches["rest"] ?: return false
    return dayJson.encodeToString(rest).encodeUtf8().sha256().hex() == REST_SEQUENCE
}

// 当天原恢复窗口已经选定。跳过和中止都不腾出第二份恢复，不影响散步和补报不适。
internal fun DayState.reservedForFridayRecovery(id: String) =
    (id == "stretch" || id == "ride") && appointments.any { it.isFridayRecovery }

/** 进入引导和确认整轮是两个动作。选修首次必须获开始回执；回执丢失时只刷新，不猜已经做过。 */
internal fun DayView.permitsRecoveryConfirmation(slot: Assignment): Boolean =
    slot in state.appointments && (slot.elective == null || slot.activityState == "started") &&
        recoveryLesson(slot.id) != null
