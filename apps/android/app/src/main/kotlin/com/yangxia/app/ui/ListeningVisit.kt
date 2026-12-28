package com.yangxia.app.ui

import com.yangxia.app.day.Assignment
import com.yangxia.app.day.DayView
import com.yangxia.app.day.appointments
import com.yangxia.app.day.profileDate
import com.yangxia.app.day.reviewRestricted
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.ownerOrNull
import com.yangxia.app.storage.CachedProfileEntity
import com.yangxia.app.storage.CollectionLimits
import com.yangxia.app.storage.LocalCollection
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import java.util.UUID

/** 只保留时段定位依据，不保留问答、授权结论或进行中的操作。 */
internal class ListeningSlot(
    val id: String,
    val slots: List<Assignment>,
    val courses: List<Pair<String, String>>,
)

/** 仅在内存定位原页面。播放组件只接收随机的本次标识，不接收档案、登录或当天信息。 */
internal class ListeningVisit(val identity: List<String>, val selection: ListeningSlot? = null) {
    val key: String = UUID.randomUUID().toString()
}

internal fun Flow<CollectionLimits>.retainedLimits(scope: CoroutineScope) =
    stateIn(scope, SharingStarted.Eagerly, null)

internal suspend fun Flow<CollectionLimits?>.awaitListeningBlock(id: String, owner: String, allowed: Flow<Boolean>) {
    combine(allowed) { limits, ok -> ok && limits?.forOwner(id, owner) == LocalCollection.OPEN }.first { !it }
}

internal fun DayView.canListenHere(profile: CachedProfileEntity?, login: AuthCredentials?): Boolean =
    profile != null && profile.profileId == profileId && profile.supportedForWorkout && !profile.hasConflict &&
        login?.sessionKind == "mobile_account" && login.boundProfileId == null && login.ownerOrNull(profileId) == cache.owner &&
        profile.age == "a18" && profile.product == "18-39岁-居家版" && spec.age == "a18" && spec.venue == "home" &&
        state.calendar?.let { it.listeningOn == date && it.pilot && it.canManage && !it.paused && !it.pendingChange } == true &&
        cache.blocked == null && !reviewRestricted && !state.cannotRelax && !state.halfReminder &&
        !hasConsumedUnclosedStart && retryStartId == null && state.decision == "照常" &&
        state.appointments.none { it.activityState == "started" && !it.completed }

internal fun DayView.isCurrentListeningDay(wall: Long, elapsed: Long) =
    runCatching { cache.profileDate(wall, elapsed) == date }.getOrDefault(false)
