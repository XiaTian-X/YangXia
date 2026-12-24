package com.yangxia.app.day

import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.storage.CachedCourseEntity
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject

/** 只在显示时查表。发布、补传、断点、语音授权和去重始终使用原快照。 */
@Serializable
private data class Entry(val title: String, val category: String, val kind: String)

private val catalog by lazy {
    val text = checkNotNull(Entry::class.java.getResourceAsStream("/lesson-catalog.json"))
        .bufferedReader().use { it.readText() }
    dayJson.decodeFromString<Map<String, Map<String, Entry>>>(text)
}

internal const val UNKNOWN_LESSON = "待核对的课程"
internal const val CHECK_FOLLOW = "未能核对另做项目，请查看原安排"

internal data class LessonName(
    val title: String, val category: String, val state: String? = null,
    val part: String? = null, val training: String? = null,
) {
    fun details(teacher: String? = training) =
        listOfNotNull(category, state, teacher, part).joinToString(" · ")

    val label get() = "$title · ${details()}"
}

private val unknown = LessonName(UNKNOWN_LESSON, "查看原资料")
private val oldDayReference = Regex("""(?<![A-Za-z+])(B\+C|[A-D]) 日""")

/** 旧缓存把周日当作空档，缺少跨周核对。不改原件，不替本人决定新日期。 */
internal fun Readiness.moveDayGuide(product: String): String {
    if (age in setOf("a18", "a40") && ("这一练挪到周日" in moveDay ||
            "周末集中" in moveDay && "跨周也要看" !in moveDay))
        return "改期前请在周课表核对前后两练，跨周也要看。只选符合间隔要求的空日，挪不开就跳过。请联网刷新，核对新版模板。"
    return originalGuide(product, moveDay)
}

/** 只给旧版说明加出处，不改引文、动作名、朗读内容和缓存。 */
internal fun originalGuide(product: String?, text: String): String {
    val table = catalog[product] ?: return text
    val titles = oldDayReference.findAll(text).mapNotNull { table[it.groupValues[1]]?.title }.distinct().toList()
    return if (titles.isEmpty()) text else "历史原件 · ${titles.joinToString("、")}\n$text"
}

/** 对齐核心库 lesson-label。null 表示保留自建或非试点课原有显示，未核实的试点课单独提示。 */
internal fun CourseDto.lessonName(): LessonName? {
    val s = source
    if (edited == true || s.plan != "yangxia.plans/1") return null
    val table = catalog[s.product] ?: return null
    val entry = table[s.day] ?: return unknown
    val stable = s.product.endsWith("（稳定期）")
    val phase = if (stable) "稳定" else "起始"
    if (!s.phase.isNullOrEmpty() && s.phase != phase) return unknown
    if (s.type == "减量") {
        if (stable || s.day !in setOf("A", "B+C", "D")) return unknown
    } else if (s.day == "B+C" || !s.type.isNullOrEmpty() && s.type != "标准") return unknown
    val bodyweight = s.product.contains("纯徒手版")
    val minimum = s.variant == "minimum-push" || s.variant == "minimum-squat"
    val version = when (s.variant.orEmpty()) {
        "" -> if (s.half == true) "半量" else null
        "minimum-push", "minimum-squat" -> "最低可行"
        "short" -> "精简版"
        "grip" -> if (bodyweight && s.day == "D") "握力累了换超人式" else return unknown
        "low-bar" -> if (bodyweight && s.day == "C") "固定低杠反向划船" else return unknown
        else -> return unknown
    }
    if (s.half == true && !s.variant.isNullOrEmpty()) return unknown
    val title = if (minimum) allItems().singleOrNull()?.name?.takeIf(String::isNotBlank) ?: return unknown else entry.title
    val state = listOfNotNull("减量周".takeIf { s.type == "减量" }, version).joinToString(" · ").ifEmpty { null }
    val part = coaching?.part?.takeIf { it.of > 1 }?.let { "第 ${it.n} 部分，共 ${it.of} 部分" }
    val training = if (coaching?.training == true) (if (s.week == 1) "培训期" else "保留培训期提示") else null
    return LessonName(title, if (minimum) "力量" else entry.category, state, part, training)
}

/** 原清单缺失和明确下发空数组不能混为一谈。 */
internal fun CachedCourseEntity.hasFollowList(): Boolean = runCatching {
    dayJson.parseToJsonElement(envelopeJson).jsonObject["follow"] is JsonArray
}.getOrDefault(false)

private val cardioNames = setOf("动感单车", "徒手有氧")

/** at 是本部分自动动作的插入位置。不能从名称、顺序说明或数组下标推算。 */
internal fun DeliveryEnvelopeDto.circuitNotice(known: Boolean = true, row: CachedCourseEntity? = null): String? {
    val source = course.source
    if (source.day != "D" || course.lessonName()?.category != "综合") return null
    if (!known || row != null && row.lessonName(this)?.category != "综合") return CHECK_FOLLOW
    val matches = followItems().filter { it.first in cardioNames }
    if ((course.coaching?.part?.n ?: 1) != 1) return if (matches.isEmpty()) null else CHECK_FOLLOW
    if (matches.isEmpty() && source.variant == "short") return null
    val cardio = matches.singleOrNull() ?: return CHECK_FOLLOW
    val item = follow.filterIsInstance<JsonObject>().singleOrNull {
        (it["name"] as? JsonPrimitive)?.content == cardio.first
    } ?: return CHECK_FOLLOW
    val at = item["at"] as? JsonPrimitive ?: return CHECK_FOLLOW
    if (at.isString || at.intOrNull != 0) return CHECK_FOLLOW
    val home = source.product.contains("居家版")
    val name = if (home) "动感单车" else "徒手有氧"
    val reason = (item["reason"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return CHECK_FOLLOW
    if (cardio.first != name || reason.isBlank() || "播放结束后" in reason || "前暂停" in reason) return CHECK_FOLLOW
    if (source.half == true) return if ("半量" in reason && "跳过" in reason) "本次半量，跳过有氧，不额外补做。" else CHECK_FOLLOW
    if ("半量" in reason || "跳过" in reason) return CHECK_FOLLOW
    val activity = if (home) "单车有氧" else "徒手有氧"
    return "先按本周安排另做${activity}，再跟练全身循环。自动跟练不含有氧。"
}

/** 位置不明时保留核对提示和其余原项目，不能又在提醒卡里展示相互矛盾的顺序。 */
internal fun DeliveryEnvelopeDto.displayFollowItems(known: Boolean = true, row: CachedCourseEntity? = null): List<Pair<String, String>> =
    if (circuitNotice(known, row) == CHECK_FOLLOW) followItems().filterNot { it.first in cardioNames } else followItems()

private fun CachedCourseEntity.readLesson() = runCatching {
    dayJson.decodeFromString<DeliveryEnvelopeDto>(envelopeJson)
}.getOrNull()

/** 只读同一份缓存。作废课不一定有原信封，也没有资格用当前档案反推原课。 */
internal fun CachedCourseEntity.lessonName(env: DeliveryEnvelopeDto? = readLesson()): LessonName? {
    val course = env?.course ?: return unknown
    val s = course.source
    val lesson = course.lessonName() ?: return null
    if (env.profileId.isNotEmpty() && env.profileId != profileId ||
        env.snapshotHash.isNotEmpty() && env.snapshotHash != snapshotHash ||
        env.day.isNotEmpty() && env.day != day ||
        course.id != courseId || s.day != day || s.week != week || s.segment != null && s.segment != segment ||
        (s.half == true) != half || status == "active" && s.variant.orEmpty() != variant ||
        (course.coaching?.part?.n ?: 1) != part || (course.coaching?.part?.of ?: 1) != parts) return unknown
    return lesson
}

internal fun CachedCourseEntity.historyLabel(): String {
    val number = if (parts > 1) "第 $part 部分" else null
    val oldPlaceholder = "第 $week 周 $day 日" + (number?.let { " · $it" } ?: "")
    val env = readLesson()
    if (env == null) {
        if (status != "active" && envelopeJson.isNotBlank()) return unknown.label
        val title = courseName.takeUnless { it.isBlank() || it == oldPlaceholder } ?: unknown.label
        val partLabel = if (status != "active" && number != null) "$number，共 $parts 部分" else number
        return listOfNotNull(title, "半量".takeIf { half }, partLabel).joinToString(" · ")
    }
    return lessonName(env)?.label ?: listOfNotNull(courseName, number).joinToString(" · ")
}

/** 课表点名必须找同批原课。已开练则按本次实收版本，不能把最低可行再显示成完整主课。 */
internal fun DayView.assignmentName(slot: Assignment, rows: List<CachedCourseEntity>): String {
    val start = state.starts.filter { it.batchId == slot.batchId }.maxByOrNull { it.part }
    val adjusted = slot.date == date && state.calendar?.pilot == true &&
        state.decision in setOf("最低可行", "精简版")
    // 调整尚未实际开练时可能仍有两项可选。保留选择，不替本人确定是哪一项。
    val offered = if (adjusted) state.allowedVariants?.singleOrNull() else ""
    if (start == null && adjusted && offered == null) return "${state.decision} · 核对本次项目"
    val row = rows.singleOrNull {
        it.profileId == profileId && it.status == "active" && it.batchId == slot.batchId && it.day == slot.day &&
            it.half == slot.half && if (start == null) it.variant == offered && it.part == 1
            else it.courseRecordId == start.courseRecordId && it.variant == start.variant && it.part == start.part &&
                it.half == start.half && it.parts == start.parts
    }
    val env = row?.readLesson()
    val lesson = row?.lessonName(env)
    if (env?.course?.edited == true) return env.course.name
    if (lesson == null) return if (state.calendar?.pilot == true) unknown.label
        else "正式课 · ${slot.day} 日" + if (slot.half) " · 半量" else ""
    // 时段指整节课，续练提示再说明接下来练哪一部分。
    val ref = if (row.parts > 1 && lesson.title != UNKNOWN_LESSON) lesson.copy(part = "共 ${row.parts} 部分") else lesson
    return "${ref.title}\n主课 · ${ref.details()}"
}
