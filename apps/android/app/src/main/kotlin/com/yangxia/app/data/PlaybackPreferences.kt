package com.yangxia.app.data

import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.PlaybackSettingsDto
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/** null 表示本人没选过，不拿播放器的默认值填充档案。老档案和手机写接口的上限不同。 */
internal data class PlaybackPreferences(
    val lead: JsonPrimitive? = null,
    val after: String? = null,
    val timing: String? = null,
) {
    init {
        require(lead == null || lead == ALL || !lead.isString && lead.intOrNull in 0..60)
        require(after == null || after == "quiet" || after == "pluck")
        require(timing == null || timing == "on-up" || timing == "on-rep")
    }

    val wire get() = buildJsonObject {
        if (lead != null) put("breathLead", lead)
        if (after != null) put("breathAfter", after)
        if (timing != null) put("countTiming", timing)
    }

    fun changesFrom(base: PlaybackPreferences) = PlaybackPreferences(
        lead.takeUnless { it == base.lead }, after.takeUnless { it == base.after }, timing.takeUnless { it == base.timing },
    )

    fun applying(change: PlaybackPreferences) = PlaybackPreferences(
        change.lead ?: lead, change.after ?: after, change.timing ?: timing,
    )

    fun requireWritable() {
        require(lead == null || lead == ALL || lead.intOrNull in 0..10)
        require(lead != null || after != null || timing != null)
    }

    companion object {
        val ALL = JsonPrimitive("all")

        fun parse(value: JsonObject): PlaybackPreferences {
            val result = PlaybackPreferences(
                value["breathLead"] as? JsonPrimitive,
                (value["breathAfter"] as? JsonPrimitive)?.content,
                (value["countTiming"] as? JsonPrimitive)?.content,
            )
            require(result.wire == value) { "无法核对播报设置，请先更新手机和服务端。" }
            return result
        }
    }
}

/** 版本、偏好与授权始终来自同一份名单，不能把重读到的新版本塞给旧草稿。 */
internal data class PlaybackSnapshot(
    val id: String,
    val grantId: String,
    val version: Int,
    val values: PlaybackPreferences,
) {
    init {
        require(id.isNotBlank() && grantId.isNotBlank() && version > 0)
    }
}

/** 仅在拿到完整回执后创建。手机缓存失败不会撤销服务端已经写入的内容。 */
internal data class SavedPlayback(val snapshot: PlaybackSnapshot, val cached: Boolean = true)

internal fun samePlayback(left: String?, right: String?): Boolean = left == right || runCatching {
    Json.parseToJsonElement(left ?: "{}").jsonObject == Json.parseToJsonElement(right ?: "{}").jsonObject
}.getOrDefault(false)

/**
 * 服务端预计算已经合并了当时的档案偏好，不能再叠加本次选择。
 * 只核对本次指定的覆盖项，培训课按原课锁定呼吸，全局下限继续保留。
 */
internal fun PlaybackSettingsDto.matchesPlayback(course: CourseDto, raw: String?): Boolean {
    if (raw.isNullOrBlank()) return true
    val prefs = runCatching { PlaybackPreferences.parse(Json.parseToJsonElement(raw).jsonObject) }.getOrNull()
        ?: return false
    if (prefs.timing != null && prefs.timing != countTiming) return false
    val coaching = course.coaching
    if (coaching?.training == true) return true
    if (prefs.lead != null && prefs.lead != breathLead) return false
    val after = prefs.after ?: return true
    val floor = coaching?.floor == "pluck" || course.age == "a65"
    return breathAfter == if (floor && breathLead != PlaybackPreferences.ALL) "pluck" else after
}
