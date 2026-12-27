package com.yangxia.app.data

import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.day.ACTIVITY_FORMAT
import com.yangxia.app.day.DayEvent
import com.yangxia.app.day.DayState
import com.yangxia.app.day.dayJson
import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.network.SessionSyncResponse
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingDay
import com.yangxia.app.storage.PendingSessionEntity
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject

/** 仅明确的健康信息缺项暂停收记录。旧响应缺角色或只有风险项时，不据此解除已经知道的限制。 */
internal fun ConsentStatusDto.collectionHold(profileAge: String): Boolean? {
    val health = items.filter { it.scope == "训练" && it.kind == "健康信息" }
    if (withdrawRequestedAt != null || health.any { it.status == "缺" || it.needsHealthUpdate }) return true
    val roles = when (age.ifEmpty { profileAge }) {
        "a13" -> setOf("本人", "监护人")
        "a06" -> setOf("监护人")
        "a18", "a40", "a65" -> setOf("本人")
        else -> return null
    }
    if (health.size != roles.size || health.map { it.by }.toSet() != roles ||
        health.any { it.status != "齐" && it.status != "过期" }) return null
    // 仅助手接收方改变时，旧健康告知仍允许收记录。风险告知和菜单另核。
    return false
}

/** 撤回后重新确认时，展示版包含撤回标记，原件保存的仍是告知正文版本。 */
internal fun ConsentStatusDto.hasConfirmedSelf(kind: String, version: String, scope: String): Boolean {
    if (withdrawRequestedAt != null || version.isBlank() ||
        !(scope == "训练" && kind in setOf("健康信息", "风险告知") || scope == "菜单" && kind == "风险告知")) return false
    val item = items.singleOrNull { it.by == "本人" && it.kind == kind && it.scope == scope } ?: return false
    val record = item.have ?: return false
    return item.canConfirm && !item.needInPerson && item.status == "齐" && item.version == version &&
        !item.needsHealthUpdate && record.version.isNotBlank() && record.via.isNotBlank() &&
        runCatching { LocalDate.parse(record.date).toString() == record.date }.getOrDefault(false)
}

internal class UnverifiedConsent : IllegalStateException("未核实本次确认，请联网刷新档案，只办仍缺的项。")

internal class UnverifiedReceipt : IllegalStateException(
    "还没核实是否收件，原件在这台手机上。请联网刷新后再同步，仍无法核实时请管理人核对配套服务版本。"
)

/** 只留当前会话的显示依据。已收不能替代完成、解除限制或取回本机课程。 */
data class SyncReceipt(
    val profileId: String,
    val owner: String,
    val date: String?,
    val practice: Boolean,
    val restricted: Boolean,
    val safetyOnly: Boolean,
    val recheckRequired: Boolean,
    internal val pendingIds: Set<String> = emptySet(),
    internal val eventId: String? = null,
)

private const val MAX_RECEIPTS_PER_PROFILE = 32
private val SyncReceipt.special get() = safetyOnly || recheckRequired

/** 只汇总本批已核实的普通收件。受限、只收不适和仍需补答的记录在原件下逐项说明。 */
internal data class UploadCount(val profileId: String, val owner: String, val days: Int, val practices: Int) {
    fun forOwner(id: String?, key: String?): String? {
        if (id != profileId || key != owner) return null
        val items = listOfNotNull(
            if (days > 0) "$days 条当天记录" else null,
            if (practices > 0) "$practices 条练习记录" else null,
        )
        return "本次同步已收到 " + items.joinToString("、") + "。"
    }
}

internal fun SyncReport.ordinaryCount(id: String, owner: String?, separateEvent: String? = null): UploadCount? {
    if (owner == null || authLost || !appliesTo(id, owner)) return null
    val mine = receipts.filter { it.profileId == id && it.owner == owner }
    // 单独一条刚保存的当天记录已经有专门的反馈。混批仍按本次实际收到的普通记录统计。
    if (separateEvent != null && mine.singleOrNull()?.eventId == separateEvent) return null
    val ordinary = mine.filter { !it.special && !it.restricted }
    if (ordinary.isEmpty()) return null
    val practices = ordinary.count { it.practice }
    return UploadCount(id, owner, ordinary.size - practices, practices)
}

/** 仅按服务器回读仍待核的原编号更新。不把收件当作办结。 */
internal fun SyncReceipt.withPending(ids: Set<String>?): SyncReceipt {
    if (!recheckRequired || ids == null) return this
    val left = pendingIds.intersect(ids)
    return copy(pendingIds = left, recheckRequired = left.isNotEmpty())
}

/** 只有本批普通消息可替换。部分收件和仍未核的旧答按原事件去重，避免之后的成功将它们淹没。 */
internal fun List<SyncReceipt>.withReceipt(
    next: SyncReceipt, firstOfBatch: Boolean, pending: Set<String>?,
): List<SyncReceipt> {
    val previous = filter { it.profileId == next.profileId && it.owner == next.owner &&
        (next.eventId == null || next.eventId != it.eventId) }
        .map { it.withPending(pending) }.filter { !firstOfBatch || it.special }
    val (special, ordinary) = (previous + next).partition { it.special }
    val keep = special.takeLast(MAX_RECEIPTS_PER_PROFILE)
    return filterNot { it.profileId == next.profileId } + keep +
        ordinary.takeLast(MAX_RECEIPTS_PER_PROFILE - keep.size)
}

/** 只有重新拿到同档可用的完整「今天」，才撤掉先前的临时受限收件提示。 */
internal fun List<SyncReceipt>.afterToday(id: String, owner: String, pending: Set<String>): List<SyncReceipt> =
    mapNotNull { ack ->
        when {
            ack.profileId != id -> ack
            ack.owner != owner -> null
            else -> ack.withPending(pending).takeIf { it.special }?.copy(restricted = false)
        }
    }

/** 老手机的无开练号练习用过 created，也有只返回作废信号的旧服务。不得把兼容分支套用到新请求。 */
internal fun SessionSyncResponse.matchesUpload(
    day: PendingDay?, event: DayEvent?, session: PendingSessionEntity?,
): Boolean {
    val linked = receiptOnly || receiptKind != null || receiptRequestId != null ||
        receiptProfileId != null || receiptStartEventId != null
    if (!ok || (day == null) == (session == null)) return false
    val legacy = session != null && session.startEventId == null && !linked
    if (status != "accepted" && status != "duplicate" &&
        !(legacy && (status == "created" || status.isEmpty() && (staleCourse || invalidatedCourses.isNotEmpty())))) return false
    if (linked && (profileVersion == null || profileVersion <= 0 || !canCollectDayEvents ||
            activeCourseRecordIds == null || dayState == null || serverNow.isNullOrBlank() ||
            timezone.isNullOrBlank() || screeningRequired || receiptOnly != (readiness == null) ||
            receiptOnly && activeCourseRecordIds.isNotEmpty())) return false
    if (session != null) {
        if (safetyOnly || recheckRequired) return false
        // 老服务可能仅凭同档幂等键返回 duplicate，不能据此移除带开练编号的真实练习。
        if (!linked && session.startEventId != null && status == "duplicate") return false
        return !linked || (receiptKind == "session" && !id.isNullOrBlank() &&
            receiptProfileId == session.profileId && receiptRequestId == session.idempotencyKey &&
            !session.startEventId.isNullOrBlank() && receiptStartEventId == session.startEventId &&
            !session.courseRecordId.isNullOrBlank() && !session.courseSnapshotHash.isNullOrBlank())
    }
    if (day == null || event == null || day.id != event.id) return false
    if (safetyOnly && (event.schema != ACTIVITY_FORMAT || !event.symptoms.any)) return false
    if (receiptOnly && !day.offline) return false
    return !linked || (receiptKind == "day" && receiptProfileId == day.profileId &&
        receiptRequestId == day.id && receiptStartEventId == null &&
        (!recheckRequired || !event.checkedIds.isNullOrEmpty()))
}

internal fun SessionSyncResponse.displayReceipt(
    profileId: String, owner: String, event: DayEvent?, session: PendingSessionEntity?, cache: DayCache?,
): SyncReceipt {
    val date = if (event != null) event.priorDate ?: event.date else runCatching {
        Instant.parse(requireNotNull(session).startedAt).atZone(ZoneId.of(requireNotNull(timezone ?: cache?.timezone)))
            .toLocalDate().toString()
    }.getOrNull()
    val pending = if (recheckRequired && event != null) {
        val active = dayJson.decodeFromJsonElement<DayState>(checkNotNull(dayState)).pendingIds
        event.checkedIds.orEmpty().intersect(active.toSet())
    } else emptySet()
    return SyncReceipt(profileId, owner, date, session != null, receiptOnly || cache?.blocked != null,
        safetyOnly, pending.isNotEmpty(), pending, event?.id)
}

/** 无需管理权限的最小提示，只从完整的今天取得，不传出日期安排、草稿或处理权限。 */
data class ScheduleNotice(val profileId: String, val owner: String, val date: String, val expired: Boolean, val locked: Boolean = false)

internal fun MobileTodayResponse.checkedScheduleNotice(login: AuthCredentials, cache: DayCache, day: DayState): ScheduleNotice? {
    val id = profile.id
    val owner = login.ownerOrNull(id) ?: return null
    if (!supported || profile.hasConflict || consentRequired != null || entryAction != null && entryAction != "review_on_web" ||
        profile.grantId != login.grants[id] || !canCollectDayEvents || screeningRequired || readiness == null ||
        consentSuggested?.items?.any { it.needsHealthUpdate } == true || cache.blocked != null ||
        cache.profileId != id || cache.owner != owner || cache.timezone != profile.timezone ||
        cache.version != profile.version || day.cannotStart || day.pendingIds.isNotEmpty() ||
        day.recoveries.isNotEmpty() || day.starts.isNotEmpty() || day.calendar?.managed != true ||
        day.calendar.weekStart == null || day.calendar.weekEnd == null ||
        day.date !in day.calendar.weekStart..day.calendar.weekEnd ||
        day.calendar.assignments.any { it.date == day.date }) return null
    return runCatching {
        val raw = scheduleNotice?.jsonObject ?: return null
        val locked = raw["locked"] == JsonPrimitive(true) && "expired" !in raw
        val expired = raw["expired"] == JsonPrimitive(true) && "locked" !in raw
        if ((!locked && !expired) || raw["date"] != JsonPrimitive(day.date) ||
            cache.syncedAt != Instant.parse(serverNow).toEpochMilli() ||
            Instant.ofEpochMilli(cache.syncedAt).atZone(ZoneId.of(cache.timezone)).toLocalDate().toString() != day.date) return null
        ScheduleNotice(id, owner, day.date, expired, locked)
    }.getOrNull()
}
