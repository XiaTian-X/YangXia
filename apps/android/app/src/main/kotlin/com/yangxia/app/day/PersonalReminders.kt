package com.yangxia.app.day

import com.yangxia.app.storage.DayCache
import com.yangxia.app.storage.PendingDay
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID
import kotlinx.serialization.Serializable

/** 仅本人设备使用。类别对应“记其他运动”的现有选项，不提供时长或强度建议。 */
@Serializable
internal enum class PersonalKind(val label: String, val sport: String? = null) {
    WALK("散步", "散步"),
    RUN("慢跑", "跑步"),
    MEDITATE("睡前冥想"),
    STRETCH("拉伸"),
    RIDE("骑车", "骑车"),
    SWIM("游泳", "游泳"),
    BALL("球类", "球类"),
    ROPE("跳绳", "跳绳"),
    DANCE("太极和广场舞", "太极和广场舞"),
    HIKE("徒步", "徒步"),
}

/** 仅投影当前身份、当天已写到本机队列的真实运动，已同步的旧记录不猜配。 */
data class PersonalActivity(val id: String, val category: String, val minutes: Int, val savedAt: String)

internal fun PendingDay.personalActivity(cache: DayCache, date: String): PersonalActivity? {
    if (!offline || owner.isBlank() || owner != cache.owner || profileId != cache.profileId || id.isBlank()) return null
    return runCatching {
        val e = dayJson.decodeFromString<DayEvent>(event)
        val category = e.category ?: return null
        val minutes = e.minutes ?: return null
        if (e.schema != ACTIVITY_FORMAT || e.id != id || e.date != date || minutes !in 1..1440 ||
            PersonalKind.entries.none { it.sport == category }) return null
        val at = Instant.ofEpochMilli(createdAt).atZone(ZoneId.of(cache.timezone))
        PersonalActivity(id, category, minutes, at.format(DateTimeFormatter.ofPattern("HH:mm:ss")))
    }.getOrNull()
}

@Serializable
internal data class PersonalTime(val start: String, val end: String) {
    init {
        require(start.matches(CLOCK) && end.matches(CLOCK) && start < end) {
            "结束时间要晚于开始时间，不能跨午夜。"
        }
    }

    fun overlaps(from: String, to: String) = start < to && from < end

    companion object {
        private val CLOCK = Regex("([01][0-9]|2[0-3]):[0-5][0-9]")

        fun parse(raw: String): String {
            val input = raw.trim().replace('：', ':')
            require(input.matches(Regex("[0-9]{1,2}:?[0-9]{2}"))) { "请用 08:30 或 0830 这样的格式输入时间。" }
            val time = input.replace(":", "").padStart(4, '0')
            val formatted = time.take(2) + ":" + time.takeLast(2)
            require(formatted.matches(CLOCK)) { "请填写 00:00 至 23:59 之间的时间。" }
            return formatted
        }
    }
}

@Serializable
internal enum class PersonalMark { OPEN, DONE, SKIPPED, REMOVED, RECORDED }

@Serializable
internal data class PersonalException(val time: PersonalTime, val mark: PersonalMark, val eventId: String? = null)

/** 一个时段一个系列。单次改时、跳过、完成和删除都覆盖该日期，按系列改时不得重铺。 */
@Serializable
internal data class PersonalSeries(
    val kind: PersonalKind,
    val first: String,
    val time: PersonalTime,
    val weekdays: Set<Int>,
    val id: String = UUID.randomUUID().toString(),
    val changes: Map<String, PersonalTime> = emptyMap(),
    val exceptions: Map<String, PersonalException> = emptyMap(),
    val stopFrom: String? = null,
) {
    init {
        require(weekdays.all { it in 1..7 }) { "请重新选择星期。" }
    }

    fun on(date: LocalDate): PersonalItem? {
        val day = date.toString()
        if (day < first || stopFrom != null && day >= stopFrom) return null
        val applies = if (weekdays.isEmpty()) day == first else date.dayOfWeek.value in weekdays
        if (!applies) return null
        val exception = exceptions[day]
        if (exception?.mark == PersonalMark.REMOVED) return null
        val slot = exception?.time ?: changes.filterKeys { it <= day }.maxByOrNull { it.key }?.value ?: time
        return PersonalItem(id, day, kind, slot, weekdays, exception?.mark ?: PersonalMark.OPEN)
    }
}

internal data class PersonalItem(
    val seriesId: String,
    val day: String,
    val kind: PersonalKind,
    val time: PersonalTime,
    val weekdays: Set<Int>,
    val mark: PersonalMark,
) {
    val id get() = "$seriesId/$day"

    /** 跳过只停提醒，已发布时段要等周历正式改排才释放。 */
    fun conflicts(plan: List<Assignment>) =
        plan.any { it.date == day && time.overlaps(it.start, it.end) }
}

@Serializable
internal data class PersonalReminders(val series: List<PersonalSeries> = emptyList()) {
    fun on(date: LocalDate) = series.mapNotNull { it.on(date) }.sortedBy { it.time.start }

    fun linked(eventId: String) = series.any { s -> s.exceptions.values.any { it.eventId == eventId } }

    fun add(
        kind: PersonalKind, date: LocalDate, times: List<PersonalTime>, weekdays: Set<Int>, plan: List<Assignment>,
    ): PersonalReminders {
        require(times.isNotEmpty()) { "请添加一个时段。" }
        val added = times.map { PersonalSeries(kind, date.toString(), it, weekdays) }
        return replaceAndCheck(series + added, date, plan)
    }

    fun reschedule(item: PersonalItem, time: PersonalTime, following: Boolean, plan: List<Assignment>): PersonalReminders {
        val source = requireOpen(item)
        val changed = if (following && source.weekdays.isNotEmpty()) {
            source.copy(changes = source.changes.filterKeys { it < item.day } + (item.day to time),
                exceptions = source.exceptions - item.day)
        } else source.copy(exceptions = source.exceptions + (item.day to PersonalException(time, PersonalMark.OPEN)))
        return replaceAndCheck(series.map { if (it.id == source.id) changed else it }, LocalDate.parse(item.day), plan)
    }

    fun mark(
        item: PersonalItem, mark: PersonalMark, following: Boolean = false, eventId: String? = null,
    ): PersonalReminders {
        val source = requireOpen(item)
        require(mark != PersonalMark.OPEN && (!following || mark == PersonalMark.REMOVED))
        if (mark == PersonalMark.RECORDED) {
            require(item.kind.sport != null && !eventId.isNullOrBlank()) { "无法关联这次记录，请先核对。" }
            require(!linked(eventId)) {
                "这条运动已经关联其他提醒。"
            }
        } else require(eventId == null)
        val changed = if (following) source.copy(stopFrom = item.day)
            else source.copy(exceptions = source.exceptions + (item.day to PersonalException(item.time, mark, eventId)))
        return copy(series = series.map { if (it.id == source.id) changed else it })
    }

    private fun requireOpen(item: PersonalItem): PersonalSeries {
        val source = series.singleOrNull { it.id == item.seriesId }
        require(source != null && source.on(LocalDate.parse(item.day)) == item && item.mark == PersonalMark.OPEN) {
            "这一次安排已变化，请重新核对。"
        }
        return source
    }

    /** 周期是七天。每个生效日及例外日检查当天及之后一周，覆盖未定终点的重复系列。 */
    private fun replaceAndCheck(
        revised: List<PersonalSeries>, from: LocalDate, plan: List<Assignment>,
    ): PersonalReminders {
        val boundaries = mutableSetOf(from)
        val old = series.associateBy { it.id }
        val changed = revised.filter { it != old[it.id] }
        val fromDay = from.toString()
        for (s in revised) {
            for (day in s.changes.keys + s.exceptions.keys + listOfNotNull(s.first, s.stopFrom)) {
                if (day >= fromDay) boundaries.add(LocalDate.parse(day))
            }
        }
        val dates = boundaries.flatMapTo(sortedSetOf()) { boundary ->
            (0L..7L).map { boundary.plusDays(it) }
        }
        dates.addAll(plan.filter { it.date >= fromDay }.map { LocalDate.parse(it.date) })
        for (date in dates) {
            for (s in changed) {
                val row = s.on(date) ?: continue
                if (row.mark != PersonalMark.OPEN || row == old[s.id]?.on(date)) continue
                require(!row.conflicts(plan)) { "$date 和已排项目重叠，请调整提醒时段。" }
                for (other in revised) {
                    if (s.id == other.id) continue
                    val slot = other.on(date) ?: continue
                    if (slot.mark == PersonalMark.SKIPPED) {
                        require(slot.kind != row.kind || slot.time != row.time) { "$date 这一次已跳过，请选其他时段。" }
                        continue
                    }
                    require(!row.time.overlaps(slot.time.start, slot.time.end)) {
                        "$date 与另一条个人提醒重叠，请分开时段。"
                    }
                }
            }
        }
        return PersonalReminders(revised)
    }
}
