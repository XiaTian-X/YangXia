package com.yangxia.app

import com.yangxia.app.day.dayJson
import com.yangxia.app.player.*
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.screens.CourseIllustration
import com.yangxia.app.ui.screens.courseIllustration
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

/** 只给练前的实际部分配图，不从课名和原计划补项。信封沿用移动接口外层记录身份。 */
class CourseMotionPreviewTest {
    private val home = "18-39岁-居家版"
    private val body = "18-39岁-纯徒手版"
    private val bug = CourseItemDto(
        exercise = "dead-bug", name = "死虫式", mode = "alternating", alternate = AlternateDto("rightLeg"),
        tempo = TempoDto(start = "up", up = 2.0, down = 2.0), sets = 3, reps = 12,
        quote = listOf("慢慢伸直右腿同时左手向头顶伸 → 收回 → 换边"),
    )
    private val normal = CourseItemDto(exercise = "plank", name = "平板支撑", mode = "timed", duration = 30, sets = 1)
    private val angel = CourseItemDto(exercise = "wall-angel", name = "墙面天使")
    private val plank = normal.copy(exercise = "side-plank", name = "侧平板支撑")
    private val fly = CourseItemDto(exercise = "rear-fly", name = "反向飞鸟")
    private val superman = CourseItemDto(exercise = "superman", name = "超人式")
    private val press = CourseItemDto(exercise = "db-shoulder-press", name = "肩推")
    private val tap = ManualAlternateDto(
        exercise = "shoulder-tap", at = 1, name = "平板肩点·标准", level = 2, sets = 3, reps = 10, rest = 60,
        cues = CuesDto(how = "双手撑地做高位平板，双脚分开比肩宽，一手轻碰对侧肩膀，停一下，放回再换手", breath = "碰到停一下，把气呼完"),
        quote = listOf("碰到停一下，把气呼完 → 吸气，放回约 1 秒 → 换另一只手"),
    )
    private val full = "本次 2 组，每个字母 12 次，组间休息 60 秒。一组是 Y、T、W 各 12 次"
    private val half = "本次 1 组，每个字母 12 次。一组是 Y、T、W 各 12 次"
    private fun ytw(reason: String = full, at: Int = 1, next: String? = null) = buildJsonObject {
        put("name", "俯卧 YTW")
        val where = if (next == null) "本部分播放结束后" else "在「$next」前暂停"
        put("reason", "$where · $reason")
        put("at", at)
    }

    private fun sample(day: String, product: String = home, item: CourseItemDto = normal,
                       manual: ManualAlternateDto? = null, follow: List<JsonElement> = emptyList(),
                       part: PartDto? = null, halfDose: Boolean = false,
                       items: List<CourseItemDto> = when (day) {
                           "B" -> listOf(angel, plank)
                           "C" -> listOf(fly, superman)
                           "B+C" -> listOf(press, normal)
                           else -> listOf(normal, item)
                       }): DeliveryEnvelopeDto {
        val source = CourseSourceDto(product, "test", 2, day, "yangxia.plans/1", 1,
            if (day == "B+C") "减量" else "标准", "起始", half = halfDose)
        val course = CourseDto(id = "demo", name = "成品示例", source = source, coaching = CoachingDto(
            manualAlternate = manual, part = part), blocks = listOf(CourseBlockDto(items = items)))
        return DeliveryEnvelopeDto(templateHash = "release", templateVersion = "test", course = course, follow = follow)
    }

    private fun row(e: DeliveryEnvelopeDto): CachedCourseEntity {
        val c = e.course
        val s = c.source
        return CachedCourseEntity("record", "example", c.id, c.name, 1, s.week, s.day!!, s.half == true,
            "snapshot", dayJson.encodeToString(e), null, "active", null, "test", batchId = "batch",
            part = c.coaching?.part?.n ?: 1, parts = c.coaching?.part?.of ?: 1)
    }
    private fun resolve(e: DeliveryEnvelopeDto) = courseIllustration(row(e), e)

    @Test fun currentCourseOnlyNoEditedForeignStaleOrUnidentifiedSnapshots() {
        val e = sample("A", item = bug)
        val r = row(e)
        assertEquals(CourseIllustration.BUG, courseIllustration(r, e))
        for (wrong in listOf(r.copy(status = "invalidated"), r.copy(profileId = ""), r.copy(day = "B"),
            r.copy(snapshotHash = ""), r.copy(parts = 2), r.copy(variant = "lower"),
            r.copy(envelopeJson = "{}"), r.copy(envelopeJson = dayJson.encodeToString(e.copy(follow = listOf(ytw()))))))
            assertNull(courseIllustration(wrong, e))
        for (wrong in listOf(e.copy(templateVersion = "old"), e.copy(templateHash = ""),
            e.copy(snapshotHash = "other"), e.copy(profileId = "other"), e.copy(course = e.course.copy(edited = true))))
            assertNull(resolve(wrong))
        for (s in listOf(e.course.source.copy(phase = null), e.course.source.copy(week = 5),
            e.course.source.copy(plan = null), e.course.source.copy(product = "18-39岁-居家版（稳定期）")))
            assertNull(resolve(e.copy(course = e.course.copy(source = s))))
    }

    @Test fun deadBugFollowsPlankUnlessAloneInAGenuineLastPart() {
        assertEquals(CourseIllustration.BUG, resolve(sample("A", items = listOf(normal, bug))))
        assertEquals(CourseIllustration.BUG, resolve(sample("A", items = listOf(bug), part = PartDto(2, 2))))
        assertNull(resolve(sample("A", items = listOf(bug))))
        assertNull(resolve(sample("A", items = listOf(bug), part = PartDto(1, 1))))
        assertNull(resolve(sample("A", items = listOf(bug), part = PartDto(1, 2))))
        // 动作名相同但编号不同，或只是在更早的位置出现过平板支撑，都不能借图。
        val wrong = normal.copy(exercise = "side-plank")
        assertNull(resolve(sample("A", items = listOf(wrong, bug))))
        assertNull(resolve(sample("A", items = listOf(normal, wrong, bug), part = PartDto(2, 2))))
    }

    @Test fun adultHomeRightLegFirstOnlyAndOnlyInTheReceivedPart() {
        assertEquals(CourseIllustration.BUG, resolve(sample("A", item = bug, part = PartDto(2, 2))))
        assertNull(resolve(sample("A", part = PartDto(1, 2))))
        assertNull(resolve(sample("A", body, bug)))
        assertNull(resolve(sample("A", item = bug, part = PartDto(1, 2))))
        assertNull(resolve(sample("A", items = listOf(bug, normal))))
        assertNull(resolve(sample("A", items = listOf(bug, bug))))
        assertNull(resolve(sample("A", item = bug, follow = listOf(ytw()))))
        val training = sample("A", item = bug)
        val how = "仰卧抬起屈膝的双腿，双手指天，慢慢伸出左手和右腿，收回后换边"
        fun guided(cues: CuesDto?) = training.copy(course = training.course.copy(
            coaching = CoachingDto(training = true),
            blocks = listOf(CourseBlockDto(items = listOf(normal, bug.copy(cues = cues))))))
        assertEquals(CourseIllustration.BUG, resolve(guided(CuesDto(how = how))))
        assertNull(resolve(guided(null)))
        assertNull(resolve(guided(CuesDto(how = how.replace("左手和右腿", "右手和左腿")))))
        for (item in listOf(bug.copy(mode = "reps"), bug.copy(perSide = true), bug.copy(figure = "dead-bug"),
            bug.copy(alternate = AlternateDto("leftLeg")), bug.copy(quote = emptyList()), bug.copy(sets = null),
            bug.copy(quote = bug.quote + "换另一侧先做"), bug.copy(cues = CuesDto(how = "其他要领")),
            bug.copy(tempo = bug.tempo!!.copy(top = 2.0)), bug.copy(tempo = null)))
            assertNull(resolve(sample("A", item = item)))
    }

    @Test fun manualShoulderTapOnlyAtOriginalStandardWidthInTheCorrectPart() {
        assertEquals(CourseIllustration.TAP, resolve(sample("B", body, manual = tap)))
        assertNull(resolve(sample("B", home, manual = tap)))
        assertNull(resolve(sample("B", body, manual = null)))
        for (m in listOf(tap.copy(level = 1), tap.copy(level = 3), tap.copy(at = 0), tap.copy(at = 2),
            tap.copy(quote = tap.quote + "旧动作"),
            tap.copy(cues = tap.cues.copy(how = "跪姿")), tap.copy(quote = emptyList())))
            assertNull(resolve(sample("B", body, manual = m)))
        assertNull(resolve(sample("B", body, manual = tap, items = listOf(angel, normal))))
        assertNull(resolve(sample("B", body, manual = tap, items = listOf(normal, plank))))
        assertNull(resolve(sample("B", body, manual = tap, follow = listOf(ytw()))))
        assertNull(resolve(sample("B", body, manual = tap, items = listOf(bug, angel, plank))))
        // 即使 at 仍在合法数值范围内，挪到另一项前也不能显示。
        val b = listOf(normal, normal, normal, angel, plank)
        assertEquals(CourseIllustration.TAP, resolve(sample("B", body, manual = tap.copy(at = 4), items = b)))
        assertNull(resolve(sample("B", body, manual = tap.copy(at = 3), items = b)))
        val part = sample("B", body, manual = tap, items = listOf(angel), part = PartDto(4, 5))
        assertEquals(CourseIllustration.TAP, resolve(part))
        assertNull(resolve(sample("B", body, manual = tap, items = listOf(angel), part = PartDto(5, 5))))
        assertNull(resolve(sample("B", body, manual = tap, items = listOf(plank), part = PartDto(4, 5))))
    }

    @Test fun positionedFollowIsDifferentFromANameANoteOrTheOtherPartsFollow() {
        for (day in listOf("C", "B+C")) {
            val before = if (day == "C") fly else press
            val after = if (day == "C") superman else normal
            val match = ytw(next = after.name)
            val original = sample(day, follow = listOf(match))
            assertEquals(CourseIllustration.YTW, resolve(original))
            assertEquals(CourseIllustration.YTW, resolve(sample(day, halfDose = true, follow = listOf(ytw(half, next = after.name)))))
            assertNull(resolve(sample(day, halfDose = true, follow = original.follow)))
            assertNull(resolve(sample(day, part = PartDto(1, 2)).copy(notes = listOf(ytw()))))
            val boundary = sample(day, part = PartDto(3, 4), items = listOf(before), follow = listOf(ytw()))
            assertEquals(CourseIllustration.YTW, resolve(boundary))
            assertNull(resolve(sample(day, part = PartDto(4, 4), items = listOf(before), follow = listOf(ytw()))))
            assertNull(resolve(sample(day, items = listOf(before, after.copy(exercise = "other")), follow = listOf(match))))
            assertNull(resolve(sample(day, items = listOf(bug, after), follow = listOf(match))))
            for (invalid in listOf(listOf(match, match), listOf(JsonPrimitive("俯卧 YTW")),
                listOf(ytw(at = 0)), listOf(ytw(at = 2)), listOf(ytw("本次跳过", next = after.name)),
                listOf(ytw("改为负重", next = after.name)), listOf(ytw("墙站", next = after.name)), listOf(ytw("只做 Y", next = after.name))))
                assertNull(resolve(original.copy(follow = invalid)))
        }
        assertNull(resolve(sample("C", body, follow = listOf(ytw(next = superman.name)))))
    }
}
