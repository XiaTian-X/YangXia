package com.yangxia.app.storage

import android.content.Context
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.yangxia.app.day.DayView
import com.yangxia.app.day.PersonalReminders
import com.yangxia.app.day.today
import java.util.UUID
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

private val Context.personalReminders by preferencesDataStore(name = "yangxia_personal_reminders")

/** 不写入周历或模型请求。授权变化时连同本机可见副本一起清理，旧页回调不得重新写入。 */
internal class PersonalReminderStore(context: Context, private val view: DayView) {
    private val data = context.applicationContext.personalReminders
    private val key = stringPreferencesKey(prefix(view.profileId) + DevicePrefsStore.digest(view.cache.owner))

    internal data class Snapshot(val generation: String?, val reminders: PersonalReminders)

    private fun read(prefs: Preferences) = Snapshot(prefs[generation],
        prefs[key]?.let { Json.decodeFromString<PersonalReminders>(it) } ?: PersonalReminders())

    val snapshots: Flow<Snapshot> = data.data.map(::read).distinctUntilChanged()

    suspend fun update(expected: Snapshot, edit: (PersonalReminders) -> PersonalReminders): Snapshot {
        val saved = data.edit { prefs ->
            require(view.cache.today() == view.date) { "档案日期已变化，请重新核对今天的安排。" }
            require(read(prefs) == expected) { "个人提醒已变化，请重新核对。" }
            prefs[key] = Json.encodeToString(edit(expected.reminders))
        }
        return read(saved)
    }

    companion object {
        private val generation = stringPreferencesKey("generation")

        private fun prefix(id: String) = DevicePrefsStore.digest(id) + "/"

        suspend fun forgetExcept(context: Context, keep: List<String>) {
            val allowed = keep.map(::prefix)
            clear(context) { name -> allowed.none { name.startsWith(it) } }
        }

        suspend fun forget(context: Context, id: String) {
            val match = prefix(id)
            clear(context) { it.startsWith(match) }
        }

        private suspend fun clear(context: Context, remove: (String) -> Boolean) {
            context.applicationContext.personalReminders.edit { prefs ->
                prefs.asMap().keys.filter { it != generation && remove(it.name) }.forEach { prefs.remove(it) }
                prefs[generation] = UUID.randomUUID().toString()
            }
        }
    }
}
