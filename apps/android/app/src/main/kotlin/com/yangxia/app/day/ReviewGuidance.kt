package com.yangxia.app.day

import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.security.validId
import com.yangxia.app.storage.CachedProfileEntity
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.decodeFromJsonElement

/** 仅用于本人查找网页上的原周，不是放行凭据。 */
@Serializable
data class ReviewWeek(
    val kind: String, val date: String, val start: String, val week: Int, val attempt: Int? = null,
) {
    internal val period get() = "$start 至 ${LocalDate.parse(start).plusDays(6)} · 第 $week 周" +
        (attempt?.let { " · 第 $it 遍" } ?: "")
    internal val title get() = when (kind) {
        "review" -> "这一周还没复盘"
        "decide" -> "复盘已保存，下一周还没定"
        "return" -> "原训练周已结束，请到网页「排课」核对恢复训练"
        else -> "请先到手机网页「排课」核对条件"
    }
    internal fun matches(view: DayView): Boolean {
        val plan = view.state.calendar ?: return false
        return plan.pilot && plan.canManage && !plan.paused && !plan.awaitingWeek && !plan.pendingChange &&
            plan.hintDate == date && view.date == date && !view.reviewRestricted &&
            (!view.state.needsSync || kind == "check" || kind == "return") &&
            (kind != "return" || plan.weekStart == start)
    }
}

internal val DayView.reviewRestricted get() = restoreReview || state.run {
    conflict || conflictIds.isNotEmpty() || symptoms.any || blocked || pendingIds.isNotEmpty() ||
        recoveries.isNotEmpty() || requiresReview
}

/** 只保存当次登录、整份「今天」和本次授权的内存提示。补传回执不能延长有效期。 */
internal class ReviewGuidance private constructor(
    val id: String, private val owner: String, private val site: String, private val session: String,
    val version: Int, private val template: String, private val zone: String, private val syncedAt: Long,
    private val expiresAt: Long, private val week: ReviewWeek,
) {
    fun forProfile(login: AuthCredentials?, profile: CachedProfileEntity?, view: DayView?, elapsed: Long): ReviewWeek? {
        if (login == null || login.sessionKind != "mobile_account" || login.serverUrl != site ||
            login.sessionId != session || login.ownerOrNull(id) != owner || elapsed >= expiresAt ||
            profile?.profileId != id || profile.hasConflict || !profile.supportedForWorkout || view?.profileId != id) return null
        val cache = view.cache
        if (cache.owner != owner || cache.version != version || cache.timezone != zone || cache.syncedAt != syncedAt ||
            cache.blocked != null || view.spec.week != week.week || view.spec.age != profile.age ||
            view.spec.age !in setOf("a18", "a40") || view.spec.venue !in setOf("home", "bw") ||
            view.state.calendar?.templateHash != template || !week.matches(view)) return null
        return week
    }

    companion object {
        fun from(today: MobileTodayResponse, login: AuthCredentials, id: String, elapsed: Long): ReviewGuidance? {
            val raw = today.reviewGuide ?: return null
            val p = today.profile
            if (login.sessionKind != "mobile_account" || p.id != id || p.grantId != login.grants[id] ||
                p.age !in setOf("a18", "a40") || p.hasConflict || !today.supported || today.entryAction != null ||
                !today.canCollectDayEvents || today.screeningRequired || today.readiness == null ||
                today.consentRequired != null || today.consentSuggested?.items?.any { it.needsHealthUpdate } == true) return null
            val session = login.sessionId?.takeIf(::validId) ?: return null
            val owner = login.ownerOrNull(id) ?: return null
            return runCatching {
                val week = dayJson.decodeFromJsonElement<ReviewWeek>(raw)
                val day = dayJson.decodeFromJsonElement<DayState>(today.dayState ?: return null)
                val plan = day.calendar ?: return null
                val time = Instant.parse(today.serverNow)
                val local = time.atZone(ZoneId.of(p.timezone)).toLocalDate()
                val start = LocalDate.parse(week.start)
                if (!plan.pilot || !plan.canManage || plan.templateHash.isBlank() || plan.paused ||
                    week.kind !in setOf("review", "decide", "check", "return") || week.date != local.toString() ||
                    week.date != day.date || plan.hintDate != week.date || week.start != start.toString() ||
                    start.plusDays(6) > local || week.week !in 1..4 || week.week != p.week ||
                    week.kind in setOf("decide", "return") && week.week == 4 ||
                    week.kind == "return" && (plan.weekStart != week.start || plan.weekEnd != start.plusDays(6).toString() ||
                        start.plusDays(14) > local) ||
                    week.attempt != p.training?.takeUnless { it.afterMax }?.attempt ||
                    week.attempt != null && (week.week != 1 || week.attempt <= 0 || p.training?.week != 1)) return null
                val midnight = local.plusDays(1).atStartOfDay(ZoneId.of(p.timezone)).toInstant().toEpochMilli()
                ReviewGuidance(id, owner, login.serverUrl, session, p.version, plan.templateHash, p.timezone,
                    time.toEpochMilli(), elapsed + (midnight - time.toEpochMilli()), week)
            }.getOrNull()
        }
    }
}
