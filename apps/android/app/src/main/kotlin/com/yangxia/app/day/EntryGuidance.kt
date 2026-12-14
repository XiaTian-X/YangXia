package com.yangxia.app.day

import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.ownerOrNull
import java.time.Instant
import java.time.ZoneId

enum class EntryAction { REVIEW_ON_WEB, HISTORY_LOCKED }

/**
 * 仅在本次登录的内存里保留服务端明确给出的办理方向。不看课程数量，不据此放行。
 * 当前授权、上次取“今天”所属的当地日期、登录关系均须匹配。
 */
class EntryGuidance private constructor(
    val profileId: String,
    private val owner: String,
    private val action: EntryAction,
    private val expiresAt: Long,
) {
    fun forProfile(login: AuthCredentials?, id: String, elapsed: Long): EntryAction? =
        action.takeIf { profileId == id && login?.ownerOrNull(id) == owner && elapsed < expiresAt }

    companion object {
        internal fun from(today: MobileTodayResponse, login: AuthCredentials, id: String, elapsed: Long): EntryGuidance? {
            val p = today.profile
            if (p.id != id || p.grantId != login.grants[id] || p.age !in setOf("a18", "a40") ||
                !today.supported || today.consentRequired != null ||
                today.consentSuggested?.items?.any { it.needsHealthUpdate } == true) return null
            val owner = login.ownerOrNull(id) ?: return null
            val action = when (today.entryAction) {
                "history_locked" -> if (login.sessionKind == "mobile_bound") EntryAction.REVIEW_ON_WEB else EntryAction.HISTORY_LOCKED
                "review_on_web" -> EntryAction.REVIEW_ON_WEB
                else -> return null
            }
            val remaining = runCatching {
                val local = Instant.parse(today.serverNow).atZone(ZoneId.of(p.timezone))
                local.toLocalDate().plusDays(1).atStartOfDay(local.zone).toInstant().toEpochMilli() - local.toInstant().toEpochMilli()
            }.getOrNull() ?: return null
            return EntryGuidance(id, owner, action, elapsed + remaining)
        }
    }
}
