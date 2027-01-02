package com.yangxia.app.storage

import android.content.Context
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private val Context.yangXiaDataStore by preferencesDataStore(name = "yangxia_device_prefs")

data class DevicePrefs(
    val activeProfileId: String = "",
    val voiceVol: Int = 92,
    val cueVol: Int = 70,
    val breathVol: Int = 60,
    val soundStyle: String = "woodblock",
    val forceOfflineVoice: Boolean = false,
    val vibrate: Boolean = true,
    val useServerPrecomputed: Boolean = false,
    val shortTimbre: String = "female",
    val sameVoiceTextOnly: Boolean = false,
) {
    companion object {
        internal fun shortTimbreOrDefault(value: String?): String = if (value == "male") "male" else "female"
    }
}

data class ReminderSetup(val seen: Boolean, val askedNotifications: Boolean)

enum class LocalCollection { CHECKING, OPEN, HEALTH, WITHDRAWAL_PENDING, WITHDRAWN }

/** 同一份快照核对撤回和收件限制，切档时不沿用上一份的判断。 */
internal data class CollectionLimits(
    private val withdrawn: Set<String>, private val paused: Set<String>, private val uncertain: Set<String> = emptySet(),
) {
    fun forOwner(id: String, owner: String): LocalCollection = when {
        id in withdrawn -> LocalCollection.WITHDRAWN
        DevicePrefsStore.digest("$id|$owner") in uncertain -> LocalCollection.WITHDRAWAL_PENDING
        DevicePrefsStore.digest("$id|$owner") in paused -> LocalCollection.HEALTH
        else -> LocalCollection.OPEN
    }
}

/** 设备级偏好存储（仅留本机，不上传服务端；安全下限永远优先于设备偏好）。 */
class DevicePrefsStore(private val context: Context) {

    // 只记录引导操作。授权状态每次从系统读取，与账号和健康告知无关。
    val reminderSetup = context.yangXiaDataStore.data.map {
        ReminderSetup(it[KEY_REMINDER_SEEN] == true, it[KEY_NOTIFICATION_ASKED] == true)
    }

    suspend fun finishReminderSetup() {
        context.yangXiaDataStore.edit { it[KEY_REMINDER_SEEN] = true }
    }

    suspend fun markNotificationAsked() {
        context.yangXiaDataStore.edit { it[KEY_NOTIFICATION_ASKED] = true }
    }

    private fun readPrefs(p: Preferences) = DevicePrefs(
        activeProfileId = p[KEY_ACTIVE_PROFILE] ?: "",
        voiceVol = p[KEY_VOICE_VOL] ?: 92,
        cueVol = p[KEY_CUE_VOL] ?: 70,
        breathVol = p[KEY_BREATH_VOL] ?: 60,
        soundStyle = p[KEY_SOUND_STYLE] ?: "woodblock",
        sameVoiceTextOnly = p[KEY_SAME_VOICE_TEXT] ?: false,
        forceOfflineVoice = p[KEY_FORCE_OFFLINE_VOICE] ?: false,
        vibrate = p[KEY_VIBRATE] ?: true,
        useServerPrecomputed = p[KEY_USE_SERVER_PRECOMPUTED] ?: false,
        shortTimbre = DevicePrefs.shortTimbreOrDefault(p[KEY_SHORT_TIMBRE]),
    )

    val prefsFlow: Flow<DevicePrefs> = context.yangXiaDataStore.data.map { readPrefs(it) }

    suspend fun setActiveProfileId(profileId: String) {
        context.yangXiaDataStore.edit { it[KEY_ACTIVE_PROFILE] = profileId }
    }

    suspend fun update(transform: (DevicePrefs) -> DevicePrefs) {
        context.yangXiaDataStore.edit { p ->
            val next = transform(readPrefs(p))
            p[KEY_ACTIVE_PROFILE] = next.activeProfileId
            p[KEY_VOICE_VOL] = next.voiceVol.coerceIn(0, 100)
            p[KEY_CUE_VOL] = next.cueVol.coerceIn(0, 100)
            p[KEY_BREATH_VOL] = next.breathVol.coerceIn(0, 100)
            p[KEY_SOUND_STYLE] = next.soundStyle
            p[KEY_SHORT_TIMBRE] = DevicePrefs.shortTimbreOrDefault(next.shortTimbre)
            p[KEY_SAME_VOICE_TEXT] = next.sameVoiceTextOnly
            p[KEY_FORCE_OFFLINE_VOICE] = next.forceOfflineVoice
            p[KEY_VIBRATE] = next.vibrate
            p[KEY_USE_SERVER_PRECOMPUTED] = next.useServerPrecomputed
        }
    }

    /**
     * 阶段 9：一天拆成几部分时，哪几部分今天已经练完（"课程记录 id|本机日期"）。只留本机、只记 id 和日期，
     * 用来决定第 2 部分什么时候能开；三天前的自己清掉。
     */
    val donePartsFlow: Flow<Set<String>> = context.yangXiaDataStore.data.map { it[KEY_DONE_PARTS] ?: emptySet() }

    /**
     * 阶段 9：拆成几部分的课，记下这一部分本机日期哪天练完的（"课程记录 id|日期"）；
     * 练的时候有疼痛、头晕、胸闷的记成"课程记录 id|日期|stop"：这一天剩下的部分不练了。3 天前的清掉。
     */
    suspend fun markPartDone(courseRecordId: String, localDate: String, stopped: Boolean = false) {
        context.yangXiaDataStore.edit { p ->
            val keepAfter = java.time.LocalDate.parse(localDate).minusDays(3).toString()
            val cur = (p[KEY_DONE_PARTS] ?: emptySet()).filter { it.split('|').getOrNull(1).orEmpty() >= keepAfter }.toSet()
            p[KEY_DONE_PARTS] = cur + ("$courseRecordId|$localDate" + if (stopped) "|stop" else "")
        }
    }

    /** 安全与适配 S1d：这台手机看过哪一版安全须知（"档案 id|版本"）。 */
    val seenNoticesFlow: Flow<Set<String>> = context.yangXiaDataStore.data.map { it[KEY_SEEN_NOTICES] ?: emptySet() }

    suspend fun markNoticeSeen(key: String, allowStart: Boolean = true) {
        context.yangXiaDataStore.edit { p ->
            p[KEY_SEEN_NOTICES] = (p[KEY_SEEN_NOTICES] ?: emptySet()) + key
            val id = key.substringBefore('|')
            if (allowStart && id !in p[KEY_WITHDRAWN].orEmpty()) p[KEY_LOOK_OK] = p[KEY_LOOK_OK].orEmpty() + id
        }
    }

    /** 这台手机可以直接练的档案：看过安全须知了，或者这台手机不是本人的、不用看。不在里面的，练之前要先联网看一遍。 */
    val lookOkFlow: Flow<Set<String>> = context.yangXiaDataStore.data.map { it[KEY_LOOK_OK] ?: emptySet() }

    val withdrawnFlow: Flow<Set<String>> = context.yangXiaDataStore.data.map { it[KEY_WITHDRAWN].orEmpty() }

    internal val collectionLimits = context.yangXiaDataStore.data.map {
        CollectionLimits(it[KEY_WITHDRAWN].orEmpty(), it[KEY_CHECK_COLLECTION].orEmpty(), it[KEY_CHECK_WITHDRAWAL].orEmpty())
    }

    /** 与已经撤回分开。进程退出仍按原授权保留，不能按已撤回显示，也不能继续补传。 */
    internal suspend fun withdrawalPending(id: String, owner: String): Boolean {
        val p = context.yangXiaDataStore.data.first()
        return id !in p[KEY_WITHDRAWN].orEmpty() && digest("$id|$owner") in p[KEY_CHECK_WITHDRAWAL].orEmpty()
    }

    internal suspend fun setWithdrawalPending(id: String, owner: String, pending: Boolean) {
        val key = digest("$id|$owner")
        context.yangXiaDataStore.edit { p ->
            val previous = p[KEY_CHECK_WITHDRAWAL].orEmpty()
            val updated = if (pending) previous + key else previous - key
            if (updated.isEmpty()) p.remove(KEY_CHECK_WITHDRAWAL) else p[KEY_CHECK_WITHDRAWAL] = updated
            if (pending) p[KEY_LOOK_OK] = p[KEY_LOOK_OK].orEmpty() - id
        }
    }

    // 只保留原授权与档案的摘要，供同一部手机上的后台同步、重启和原身份重登核对。
    // 退出后待传原件仍在，不能靠退出清掉收件限制。其他账号、档案或新授权都不会命中。
    internal suspend fun collectionHeld(profileId: String, owner: String) =
        digest("$profileId|$owner") in context.yangXiaDataStore.data.first()[KEY_CHECK_COLLECTION].orEmpty()

    internal suspend fun holdCollection(profileId: String, owner: String, hold: Boolean) {
        val key = digest("$profileId|$owner")
        context.yangXiaDataStore.edit { p ->
            val old = p[KEY_CHECK_COLLECTION].orEmpty()
            val next = if (hold) old + key else old - key
            if (next.isEmpty()) p.remove(KEY_CHECK_COLLECTION) else p[KEY_CHECK_COLLECTION] = next
            if (hold) p[KEY_LOOK_OK] = p[KEY_LOOK_OK].orEmpty() - profileId
        }
    }

    suspend fun setWithdrawn(profileId: String, value: Boolean, owner: String? = null, retain: Boolean = false) {
        context.yangXiaDataStore.edit { p ->
            val ids = p[KEY_WITHDRAWN].orEmpty()
            p[KEY_WITHDRAWN] = if (value) ids + profileId else ids - profileId
            // 退出会清除可读的档案号，仍有原件时按原授权保留待核，重新登录也不能先传后查。
            if (owner != null) {
                val key = digest("$profileId|$owner")
                val before = p[KEY_CHECK_WITHDRAWAL].orEmpty()
                val after = if (value && retain) before + key else before - key
                if (after.isEmpty()) p.remove(KEY_CHECK_WITHDRAWAL) else p[KEY_CHECK_WITHDRAWAL] = after
            }
            if (value) p[KEY_LOOK_OK] = p[KEY_LOOK_OK].orEmpty() - profileId
        }
    }

    suspend fun setLookOk(profileId: String, ok: Boolean) {
        context.yangXiaDataStore.edit { p ->
            val cur = p[KEY_LOOK_OK] ?: emptySet()
            p[KEY_LOOK_OK] = if (ok && profileId !in p[KEY_WITHDRAWN].orEmpty()) cur + profileId else cur - profileId
        }
    }

    /** 绑定失效（bound）、账号登录失效（account）：锁住缓存的课，直到重新绑定或登录；空是没有。 */
    val lostFlow: Flow<String> = context.yangXiaDataStore.data.map { it[KEY_LOST] ?: "" }

    suspend fun setLost(kind: String) {
        context.yangXiaDataStore.edit { it[KEY_LOST] = kind }
    }

    /** 档案删了（或者看不到了）：清掉本机记的"哪几部分练过""看过哪一版"。 */
    suspend fun forget(courseRecordIds: Set<String>, profileIds: Set<String>) {
        forgetGuidance(profileIds)
        context.yangXiaDataStore.edit { p ->
            p[KEY_DONE_PARTS] = (p[KEY_DONE_PARTS] ?: emptySet()).filter { it.substringBefore('|') !in courseRecordIds }.toSet()
            p[KEY_SEEN_NOTICES] = (p[KEY_SEEN_NOTICES] ?: emptySet()).filter { it.substringBefore('|') !in profileIds }.toSet()
            p[KEY_LOOK_OK] = (p[KEY_LOOK_OK] ?: emptySet()) - profileIds
            p[KEY_WITHDRAWN] = p[KEY_WITHDRAWN].orEmpty() - profileIds
        }
    }

    // 每个档案、服务端归属分开。只存自选代号、器材类型和已读卡的摘要，不存现场回答。
    private fun guideKey(profile: String, owner: String, kind: String) =
        stringSetPreferencesKey("guide/$profile/" + digest(owner) + "/" + kind)

    fun places(profile: String, owner: String) = context.yangXiaDataStore.data.map { p ->
        p[guideKey(profile,owner,"places")].orEmpty().associate { it.substringBefore('|') to it.substringAfter('|') }
    }

    suspend fun savePlace(profile: String, owner: String, alias: String, kind: String?) {
        require(alias.matches(Regex("[\\p{L}0-9_-]{1,12}")))
        require(kind == null || kind in setOf("none","low","high","both"))
        val key = guideKey(profile,owner,"places")
        context.yangXiaDataStore.edit { p ->
            val keep = p[key].orEmpty().filterNot { it.substringBefore('|') == alias }.toSet()
            p[key] = if (kind == null) keep else keep + "$alias|$kind"
        }
    }

    fun seenLevels(profile: String, owner: String) = context.yangXiaDataStore.data.map {
        it[guideKey(profile,owner,"levels")].orEmpty()
    }

    suspend fun markLevel(profile: String, owner: String, hash: String) {
        val key = guideKey(profile,owner,"levels")
        context.yangXiaDataStore.edit { p -> p[key] = p[key].orEmpty() + hash }
    }

    suspend fun forgetGuidance(ids: Set<String>) {
        context.yangXiaDataStore.edit { p ->
            p.asMap().keys.filter { key -> ids.any { key.name.startsWith("guide/$it/") } }.forEach { p.remove(it) }
        }
    }

    /** 退出登录：本机记的这几样全清（家里共用的手机）。 */
    suspend fun forgetAll() {
        context.yangXiaDataStore.edit { p ->
            p.asMap().keys.filter { it.name.startsWith("guide/") }.forEach { p.remove(it) }
            p.remove(KEY_DONE_PARTS)
            p.remove(KEY_SEEN_NOTICES)
            p.remove(KEY_LOOK_OK)
            p.remove(KEY_WITHDRAWN)
            p.remove(KEY_LOST)
            p.remove(KEY_LOST_OWNER)
        }
    }

    companion object {
        internal fun digest(text: String) = java.security.MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
        private val KEY_REMINDER_SEEN = booleanPreferencesKey("reminder_setup_seen")
        private val KEY_NOTIFICATION_ASKED = booleanPreferencesKey("notification_asked")
        private val KEY_SEEN_NOTICES = stringSetPreferencesKey("seen_notices")
        private val KEY_LOST = stringPreferencesKey("binding_lost")
        private val KEY_LOST_OWNER = stringPreferencesKey("binding_lost_owner")
        private val KEY_LOOK_OK = stringSetPreferencesKey("look_ok_profiles")
        private val KEY_WITHDRAWN = stringSetPreferencesKey("withdrawn_profiles")
        private val KEY_CHECK_COLLECTION = stringSetPreferencesKey("check_collection")
        private val KEY_CHECK_WITHDRAWAL = stringSetPreferencesKey("check_withdrawal")
        private val KEY_DONE_PARTS = stringSetPreferencesKey("done_parts")
        private val KEY_ACTIVE_PROFILE = stringPreferencesKey("active_profile_id")
        private val KEY_VOICE_VOL = intPreferencesKey("voice_vol")
        private val KEY_CUE_VOL = intPreferencesKey("cue_vol")
        private val KEY_BREATH_VOL = intPreferencesKey("breath_vol")
        private val KEY_SOUND_STYLE = stringPreferencesKey("sound_style")
        private val KEY_SHORT_TIMBRE = stringPreferencesKey("short_timbre")
        private val KEY_SAME_VOICE_TEXT = booleanPreferencesKey("same_voice_text_only")
        private val KEY_FORCE_OFFLINE_VOICE = booleanPreferencesKey("force_offline_voice")
        private val KEY_VIBRATE = booleanPreferencesKey("vibrate")
        private val KEY_USE_SERVER_PRECOMPUTED = booleanPreferencesKey("use_server_precomputed")
    }
}
