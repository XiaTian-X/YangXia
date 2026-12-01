package com.yangxia.app.storage

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.core.stringSetPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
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
)

/** 设备级偏好存储（仅留本机，不上传服务端；安全下限永远优先于设备偏好）。 */
class DevicePrefsStore(private val context: Context) {

    val prefsFlow: Flow<DevicePrefs> = context.yangXiaDataStore.data.map { p ->
        DevicePrefs(
            activeProfileId = p[KEY_ACTIVE_PROFILE] ?: "",
            voiceVol = p[KEY_VOICE_VOL] ?: 92,
            cueVol = p[KEY_CUE_VOL] ?: 70,
            breathVol = p[KEY_BREATH_VOL] ?: 60,
            soundStyle = p[KEY_SOUND_STYLE] ?: "woodblock",
            forceOfflineVoice = p[KEY_FORCE_OFFLINE_VOICE] ?: false,
            vibrate = p[KEY_VIBRATE] ?: true,
            useServerPrecomputed = p[KEY_USE_SERVER_PRECOMPUTED] ?: false,
        )
    }

    suspend fun setActiveProfileId(profileId: String) {
        context.yangXiaDataStore.edit { it[KEY_ACTIVE_PROFILE] = profileId }
    }

    suspend fun update(transform: (DevicePrefs) -> DevicePrefs) {
        context.yangXiaDataStore.edit { p ->
            val cur = DevicePrefs(
                activeProfileId = p[KEY_ACTIVE_PROFILE] ?: "",
                voiceVol = p[KEY_VOICE_VOL] ?: 92,
                cueVol = p[KEY_CUE_VOL] ?: 70,
                breathVol = p[KEY_BREATH_VOL] ?: 60,
                soundStyle = p[KEY_SOUND_STYLE] ?: "woodblock",
                forceOfflineVoice = p[KEY_FORCE_OFFLINE_VOICE] ?: false,
                vibrate = p[KEY_VIBRATE] ?: true,
                useServerPrecomputed = p[KEY_USE_SERVER_PRECOMPUTED] ?: false,
            )
            val next = transform(cur)
            p[KEY_ACTIVE_PROFILE] = next.activeProfileId
            p[KEY_VOICE_VOL] = next.voiceVol.coerceIn(0, 100)
            p[KEY_CUE_VOL] = next.cueVol.coerceIn(0, 100)
            p[KEY_BREATH_VOL] = next.breathVol.coerceIn(0, 100)
            p[KEY_SOUND_STYLE] = next.soundStyle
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

    companion object {
        private val KEY_DONE_PARTS = stringSetPreferencesKey("done_parts")
        private val KEY_ACTIVE_PROFILE = stringPreferencesKey("active_profile_id")
        private val KEY_VOICE_VOL = intPreferencesKey("voice_vol")
        private val KEY_CUE_VOL = intPreferencesKey("cue_vol")
        private val KEY_BREATH_VOL = intPreferencesKey("breath_vol")
        private val KEY_SOUND_STYLE = stringPreferencesKey("sound_style")
        private val KEY_FORCE_OFFLINE_VOICE = booleanPreferencesKey("force_offline_voice")
        private val KEY_VIBRATE = booleanPreferencesKey("vibrate")
        private val KEY_USE_SERVER_PRECOMPUTED = booleanPreferencesKey("use_server_precomputed")
    }
}
