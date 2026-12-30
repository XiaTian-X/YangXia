package com.yangxia.app.ui.screens

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.audio.LessonReader
import com.yangxia.app.day.UNKNOWN_LESSON
import com.yangxia.app.day.dayJson
import com.yangxia.app.day.lessonName
import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.theme.YangXiaColors as C
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull

// 练前阅读图，不是 CourseItem.figure。不能交给自动跟练、计时器或导出器。
internal enum class CourseIllustration(val id: String, val title: String, val note: String) {
    BUG("dead-bug", "死虫式", "本课先右腿配左手，收回后再换侧。示范不计次，练习按本课节奏。"),
    TAP("shoulder-tap", "平板肩点 · 标准", "只示范标准位。按手动卡自行换手，碰肩停顿不按图计时。"),
    YTW("ytw", "俯卧 YTW", "按本次另做说明分别练 Y、T、W。看完图不计组。"),
}

private const val HOME = "18-39岁-居家版"
private const val BODY = "18-39岁-纯徒手版"
private const val BUG_QUOTE = "慢慢伸直右腿同时左手向头顶伸 → 收回 → 换边"
private const val BUG_HOW = "仰卧抬起屈膝的双腿，双手指天，慢慢伸出左手和右腿，收回后换边"
private const val TAP_QUOTE = "碰到停一下，把气呼完 → 吸气，放回约 1 秒 → 换另一只手"
private const val TAP_HOW = "双手撑地做高位平板，双脚分开比肩宽，一手轻碰对侧肩膀，停一下，放回再换手"

// 对应 split.ts 的 localFollow。拆在两动作之间时，手动项归前一部分末尾，不给后一部分补卡。
private fun between(moves: List<String>, at: Int, before: String, after: String, hasNextPart: Boolean) =
    at in 1..moves.size && moves[at - 1] == before &&
        (moves.getOrNull(at) == after || (at == moves.size && hasNextPart))

// 只认服务端按本部分重排的另做原件。正文、热身备注和同名替代不提供独立位置。
private fun DeliveryEnvelopeDto.separateYtw(row: JsonObject, moves: List<String>, hasNextPart: Boolean): Boolean {
    val at = (row["at"] as? JsonPrimitive)?.takeUnless { it.isString }?.intOrNull ?: return false
    val expected = if (course.source.day == "C") between(moves, at, "rear-fly", "superman", hasNextPart)
        else between(moves, at, "db-shoulder-press", "plank", hasNextPart)
    if (!expected) return false
    val where = course.allItems().getOrNull(at)?.let { "在「${it.name}」前暂停" } ?: "本部分播放结束后"
    val reason = (row["reason"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return false
    // 本版原文分别取自完整或半量的定位说明。只核说明，绝不在界面补算用量。
    return if (course.source.half == true) {
        reason == "$where · 本次 1 组，每个字母 12 次。一组是 Y、T、W 各 12 次"
    } else {
        reason == "$where · 本次 2 组，每个字母 12 次，组间休息 60 秒。一组是 Y、T、W 各 12 次"
    }
}

/** 宿主已核当天资格和整批可用性。这里额外核对本次实收原件，不跨部分找示例。 */
internal fun courseIllustration(row: CachedCourseEntity, env: DeliveryEnvelopeDto): CourseIllustration? {
    val course = env.course
    val source = course.source
    if (row.status != "active" || row.batchId.isBlank() || row.courseRecordId.isBlank() ||
        row.profileId.isBlank() || row.snapshotHash.isBlank() || row.part !in 1..row.parts ||
        row.variant.isNotEmpty() || row.invalidatedReason != null || row.courseId.isBlank() ||
        env.schema != "yangxia.delivery/1" || env.templateHash.isBlank() || env.templateVersion.isBlank() ||
        env.templateVersion != source.templates || course.schema != "yangxia.course/1" ||
        course.age != "a18" || source.phase != "起始" || source.week !in 1..4 ||
        source.type !in setOf("标准", "减量") || source.segment != row.segment) return null
    val lesson = row.lessonName(env) ?: return null
    if (lesson.title == UNKNOWN_LESSON) return null
    // 取课时身份和快照在外层，旧信封可能不含重复字段。原信封必须能还原同一份内容。
    if (runCatching { dayJson.decodeFromString(DeliveryEnvelopeDto.serializer(), row.envelopeJson) }.getOrNull() != env)
        return null
    val items = course.allItems()
    if (items.isEmpty() || items.any { it.exercise == "shoulder-tap" || it.exercise == "ytw" }) return null
    val moves = items.map { it.exercise }
    val manual = course.coaching?.manualAlternate
    val ytw = env.follow.filterIsInstance<JsonObject>().filter {
        (it["name"] as? JsonPrimitive)?.content == "俯卧 YTW"
    }
    val hasNextPart = row.part < row.parts
    return when {
        source.product == HOME && source.day == "A" && manual == null && ytw.isEmpty() -> {
            val bug = items.singleOrNull { it.exercise == "dead-bug" } ?: return null
            // 平板支撑后才是死虫式。恰在两项之间拆开时，末部分只含死虫式。
            val afterPlank = if (moves.size == 1) row.parts > 1 else moves[moves.lastIndex - 1] == "plank"
            if (hasNextPart || items.last() != bug || !afterPlank) return null
            val tempo = bug.tempo ?: return null
            CourseIllustration.BUG.takeIf {
                bug.mode == "alternating" && bug.alternate?.first == "rightLeg" && !bug.perSide &&
                    bug.figure == null && bug.duration == null && bug.name == "死虫式" &&
                    (bug.sets ?: 0) > 0 && (bug.reps ?: 0) > 0 &&
                    bug.quote.lastOrNull() == BUG_QUOTE &&
                    (bug.cues?.how == BUG_HOW || (bug.cues == null && course.coaching?.training != true)) &&
                    tempo.start == "up" && tempo.up == 2.0 && tempo.down == 2.0 &&
                    (tempo.top ?: 0.0) == 0.0 && (tempo.bottom ?: 0.0) == 0.0
            }
        }
        "dead-bug" in moves -> null
        source.product == BODY && source.day == "B" && manual != null && ytw.isEmpty() -> CourseIllustration.TAP.takeIf {
            manual.exercise == "shoulder-tap" && manual.level == 2 &&
                between(moves, manual.at, "wall-angel", "side-plank", hasNextPart) &&
                manual.name == "平板肩点·标准" && manual.cues.how == TAP_HOW &&
                manual.sets > 0 && manual.reps > 0 && !manual.cues.breath.isNullOrBlank() &&
                manual.quote.lastOrNull() == TAP_QUOTE
        }
        source.product == HOME && source.day in setOf("C", "B+C") && manual == null && ytw.size == 1 ->
            CourseIllustration.YTW.takeIf { env.separateYtw(ytw.single(), moves, hasNextPart) }
        else -> null
    }
}

@Composable
internal fun CourseMotionPreview(
    row: CachedCourseEntity, env: DeliveryEnvelopeDto,
    available: (String) -> Boolean = { true },
    render: @Composable (String) -> Unit,
) {
    val art = remember(row, env) { courseIllustration(row, env) } ?: return
    if (!available(art.id)) return
    key(row, env) {
        var expanded by remember { mutableStateOf(false) }
        val occupied = LessonReader.active || RecoveryReading.active != null
        LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { expanded = false }
        LaunchedEffect(occupied) { if (occupied) expanded = false }
        Column(Modifier.fillMaxWidth()) {
            OutlinedButton(
                onClick = { if (!LessonReader.active && RecoveryReading.active == null) expanded = !expanded },
                enabled = !occupied,
                modifier = Modifier.fillMaxWidth().testTag("course-preview-${art.id}"),
            ) {
                Text(if (expanded && !occupied) "收起示意" else "看${art.title}示意")
            }
            if (occupied) Text("请先停止朗读或试听，再看示意。", color = C.Ink2, fontSize = 13.sp)
            if (expanded && !occupied) {
                Text(art.note, color = C.Ink, fontSize = 14.sp)
                render(art.id)
            }
        }
    }
}
