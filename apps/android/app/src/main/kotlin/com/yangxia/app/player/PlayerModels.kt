package com.yangxia.app.player

import kotlinx.serialization.Required
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

@Serializable
data class TempoDto(
    @Required val start: String = "down", // "down" | "up"
    @Required val down: Double = 2.0,
    @Required val up: Double = 1.0,
    val top: Double? = null,
    val bottom: Double? = null,
) {
    // 与课程协议一致。用力和还原至少半秒，停顿可以省略或为零。
    init {
        require(start == "up" || start == "down")
        require(up in 0.5..10.0 && down in 0.5..10.0)
        require(listOfNotNull(up, down, top, bottom).all { it in 0.0..10.0 && it % 0.5 == 0.0 })
    }

    fun <T : Any> ordered(up: T, top: T?, down: T, bottom: T?): List<T> =
        if (start == "up") listOfNotNull(up, top, down, bottom) else listOfNotNull(down, bottom, up, top)
}

internal fun Double.tempoSecondsText(): String = toString().removeSuffix(".0") + " 秒"

@Serializable
data class CourseSourceDto(
    val product: String = "",
    val templates: String? = null,
    val week: Int = 1,
    val day: String? = null,
    val plan: String? = null,
    val segment: Int? = null,
    val type: String? = null,
    val phase: String? = null,
    val picks: Map<String, String>? = null,
    val half: Boolean? = null,
    val variant: String? = null,
    val offlineId: String? = null,
)

@Serializable
data class AlternateDto(val first: String)

@Serializable
data class CourseItemDto(
    val exercise: String = "",
    val name: String = "",
    val mode: String = "reps", // "reps" | "timed" | "alternating"
    val sets: Int? = null,
    val reps: Int? = null,
    val duration: Int? = null,
    val rest: Int = 60,
    val perSide: Boolean = false,
    val tempo: TempoDto? = null,
    val figure: String? = null,
    val note: String? = null,
    val quote: List<String> = emptyList(),
    /** 阶段 9：要领卡（做法、要点、常见错误、发力、呼吸原文）。 */
    val cues: CuesDto? = null,
    val alternate: AlternateDto? = null,
)

@Serializable
data class CuesDto(
    val how: String = "",
    val points: String = "",
    val errors: String = "",
    val force: String = "",
    val breath: String? = null,
)

@Serializable
data class ReminderDto(
    val id: String = "",
    val at: String? = null, // 讲解上的提醒："start" | "end"；呼吸练习上的没有
    val text: String = "",
)

@Serializable
data class BreathingDto(
    val text: String = "",
    val inhale: Int = 4,
    val exhale: Int = 6,
    val count: Int = 6,
    val posture: String = "",
    val reminders: List<ReminderDto>? = null,
)

@Serializable
data class ExplainDto(
    val charsPerSecond: Double = 4.0,
    val reminders: List<ReminderDto>? = null,
)

@Serializable
data class PartDto(
    val n: Int = 1,
    val of: Int = 1,
)

@Serializable
data class CourseBlockDto(
    val kind: String = "sets", // "sets" | "circuit"
    val rounds: Int? = null,
    val restBetweenRounds: Int? = null,
    val items: List<CourseItemDto> = emptyList(),
)

@Serializable
data class ManualAlternateDto(
    val exercise: String, val at: Int, val name: String, val level: Int,
    val sets: Int, val reps: Int, val rest: Int, val cues: CuesDto, val quote: List<String>,
)

@Serializable
data class SeniorGuideDto(val soloAllowed: Boolean, val balance: List<String> = emptyList())

@Serializable
data class CoachingDto(
    val seniorGuide: SeniorGuideDto? = null,
    val manualStand: ManualStandDto? = null,
    val manualAlternate: ManualAlternateDto? = null,
    val floor: String? = null, // "pluck" | null
    val prefs: JsonObject? = null,
    /** 阶段 9：按秒数的动作逐项下限（"pluck"）；培训期的内容；呼吸练习；讲解字速；第几部分。 */
    val timedFloor: String? = null,
    val training: Boolean? = null,
    val breathing: BreathingDto? = null,
    val explain: ExplainDto? = null,
    val part: PartDto? = null,
    /** 新课程导出时的读法。旧课不从领读次数推断来源。 */
    val speech: String? = null,
)

@Serializable
data class CourseDto(
    val schema: String = "yangxia.course/1",
    val id: String = "",
    val name: String = "",
    val age: String = "a18",
    val source: CourseSourceDto = CourseSourceDto(),
    val coaching: CoachingDto? = null,
    val presentation: JsonObject? = null,
    val blocks: List<CourseBlockDto> = emptyList(),
    val edited: Boolean? = null,
) {
    fun allItems(): List<CourseItemDto> = blocks.flatMap { it.items }
    fun units(): List<String> = blocks.flatMap { b -> b.items.map { if (b.kind == "circuit") "轮" else "组" } }
    fun plannedPerItem(): List<Pair<Int, String>> = blocks.flatMap { b ->
        b.items.map { it ->
            if (b.kind == "circuit") (b.rounds ?: 1) to "轮" else (it.sets ?: 1) to "组"
        }
    }
}

@Serializable
data class PlaybackSettingsDto(
    val bpm: Int = 60,
    val sound: String = "woodblock",
    val voiceEngine: String = "tts",
    val voiceTimbre: String = "female",
    val music: String = "none",
    val musicVolume: Int = 0,
    val voiceVolume: Int = 92,
    val soundVolume: Int = 70,
    val breathVolume: Int = 65,
    val breathLead: JsonElement? = null,
    val breathAfter: String = "pluck",
    val countTiming: String = "on-up",
    val vibrate: Boolean = true,
)

@Serializable
data class BreathPluckDto(
    val direction: String, // "inhale" | "exhale"
    val isRestPhase: Boolean = false,
)

@Serializable
data class RepDto(val n: Int = 0, val of: Int = 0)

/**
 * 跟练画面用的结构化字段（核心库 timeline.ts 的 EventView）：吸呼、左右侧、数到第几、倒数几秒都读这里，
 * 不从显示文字（display、label、breathText、tag）里解析。
 */
@Serializable
data class EventViewDto(
    val breath: String? = null, // "inhale" | "exhale" | null
    val lead: Boolean = false,
    val tempo: String? = null, // "down" | "up" | "top" | "bottom" | null
    val rep: RepDto? = null,
    val secLeft: Int? = null,
    val restTotal: Int? = null,
    val count: Int? = null,
    val side: String? = null, // 当前侧或交替动作的手腿配对
    val sideSwitch: Boolean = false,
    val done: Boolean = false,
    /** 阶段 9：开头的呼吸练习（这一口吸还是呼、第几次、一共几次、这一口还剩几秒）。 */
    val practice: PracticeDto? = null,
    /** 阶段 9：讲解（第几个动作、这一段还剩几秒、一共几秒）。 */
    val explain: ExplainViewDto? = null,
)

@Serializable
data class PracticeDto(
    val phase: String = "inhale", // "inhale" | "exhale"
    val n: Int = 1,
    val of: Int = 1,
    val secLeft: Int = 0,
)

@Serializable
data class ExplainViewDto(
    val itemIndex: Int = 0,
    val secLeft: Int = 0,
    val total: Int = 0,
)

/** 同一动作拍下属的第二句。delay 从第一声起点算，不新增动作拍或计数。 */
@Serializable
data class SecondVoiceDto(val text: String, val tokens: List<String>, val delay: Double)

@Serializable
data class TimelineEventDto(
    val time: Double = 0.0,
    val beatDur: Double = 1.0,
    val bpm: Int = 60,
    val cueType: String = "none",
    val style: String = "bell",
    val state: String = "prep", // "prep" | "action" | "rest" | "breathing" | "explain"
    val display: String = "",
    val tag: String = "",
    val label: String = "",
    val breathText: String = "",
    val srtText: String? = null,
    val voice: String? = null,
    val voiceTokens: List<String>? = null,
    val voiceVolScale: Double = 1.0,
    val voiceOffset: Double = 0.0,
    val breathPluck: BreathPluckDto? = null,
    val isLastThree: Boolean = false,
    val isSetFinalRep: Boolean = false,
    val isCountJumpBeat: Boolean = false,
    val isTimedMode: Boolean = false,
    val timedProgressRatio: Double? = null,
    val phaseGroup: String = "",
    val itemIndex: Int = 0,
    val view: EventViewDto = EventViewDto(),
    /** 阶段 9：有系统语音时念的原文（呼吸练习、讲解的第一拍）；离线词表说不出，不进 voice。 */
    val narration: String? = null,
    val voice2: SecondVoiceDto? = null,
    val screenCount: Int? = null,
)

@Serializable
data class StageDto(
    val id: String,
    val label: String,
    val isRest: Boolean = false,
    val firstEventIdx: Int = 0,
)

@Serializable
data class MotionSpanDto(
    val itemIndex: Int,
    val start: Double,
    val end: Double,
    val note: String = "doing",
    val kind: String = "pose", // "phase" | "timed" | "preview" | "pose"
    val phase: String? = null, // "up" | "down" | "top" | "bottom"
    val pose: String? = null, // "start" | "last"
)

@Serializable
data class TimelineDto(
    val events: List<TimelineEventDto> = emptyList(),
    val stages: List<StageDto> = emptyList(),
    val totalDuration: Double = 0.0,
    val motion: List<MotionSpanDto> = emptyList(),
)

@Serializable
data class PlayerPlanResultDto(
    val course: CourseDto,
    val effectiveSettings: PlaybackSettingsDto,
    val floor: String? = null, // "pluck" | null
    val timeline: TimelineDto,
    val units: List<String> = emptyList(),
    /** 按个人选择及培训锁定后实际生效的读法。 */
    val speech: String? = null,
)

@Serializable
data class MotionClipMetaDto(
    val exercises: List<String> = emptyList(),
    val frames: Int = 1,
    val dur: Double = 1.0,
    val w: Int = 200,
    val h: Int = 200,
    val phases: Map<String, List<Double>>? = null,
    val hold: Double? = null,
    val loop: Boolean = false,
    val lottieIp: Double = 0.0,
    val lottieOp: Double? = null,
)

data class LiveNextItem(
    val name: String,
    val detail: String,
    val set: String,
    val itemIndex: Int,
    val sideDose: String? = null,
)

data class LiveFrame(
    val mode: String, // "prep" | "action" | "rest"
    val title: String,
    val sub: String,
    val big: String,
    val small: String,
    val over: String,
    val ring: Double,
    val breath: String?, // "inhale" | "exhale" | null
    val phase: String,
    val phaseSec: String,
    val next: String,
    val nextItem: LiveNextItem?,
    val itemIndex: Int,
    val stageIndex: Int,
    val left: Double,
)

data class FigureFrame(
    val clip: String,
    val frame: Double,
    val lottieProgress: Float,
    val note: String,
    val perSide: Boolean,
    val itemIndex: Int,
    val isAnimatedPreview: Boolean = false,
    val isStaticHold: Boolean = false,
)

/**
 * 练前确认（核心库 PreSessionCheck）：
 * - kind = "fall"：65 岁以上每次问；答"有"不开练，照 stop 做；
 * - kind = "condition"：训练单"每次练之前确认"的条件；recorded 是档案记的（null 没确认），不一样时照 hint 换做法。
 */
@Serializable
data class PreSessionCheckDto(
    val kind: String = "condition",
    val ask: String = "",
    val stop: String? = null,
    val condition: String? = null,
    val recorded: Boolean? = null,
    val requiresYes: Boolean = false,
    /** 没确认时按哪一边（保守的一边）。档案记的是另一边、当天答成这一边：这节课是照不保守的版本排的，不开练，照 stop 做。 */
    val conservative: Boolean? = null,
    val hint: String? = null,
) {
    /** 这个回答下能不能照这节课练。 */
    fun blocks(answer: Boolean?): Boolean = when (kind) {
        "fall" -> answer == true
        else -> if (requiresYes) answer != true else answer != null && recorded != null && conservative != null && recorded != conservative && answer != recorded
    }

    /** 每次单独问陪同，回答不写进档案，缺陪同只跳过文字项。 */
    fun conditionHint(): String {
        if (requiresYes) return hint.orEmpty()
        if (condition == "本次上下台阶陪同") return hint ?: "每次都要家人在旁边，没有就不做上下台阶。"
        val rec = when (recorded) { true -> "是"; false -> "否"; null -> "没确认（按保守版本）" }
        return "档案记的是：$rec。${hint ?: "和档案记的不一样时，照成品原文换做法"}"
    }

    companion object {
        /** 迁移之前发的课没带练前确认：65 岁以上照样每次问摔倒（和核心库 FALL_CHECK 同一句）。 */
        val FALL_FALLBACK = PreSessionCheckDto(
            kind = "fall",
            ask = "上次练完以后，有没有摔倒、差点摔倒、头晕",
            stop = "今天先不跟练：告诉家人，先问医生。照成品第十二章，摔倒过的先暂停平衡练习，医生同意再练，力量动作也先问医生；差点摔倒、头晕的记进周复盘，告诉医生。",
        )
    }
}

@Serializable
data class DeliveryEnvelopeDto(
    val schema: String = "yangxia.delivery/1",
    val declaration: String = "未经专业审核，不是医学建议，不能替代医生的判断",
    val profileId: String = "",
    val profileCode: String = "",
    val segment: Int = 1,
    val week: Int = 1,
    val day: String = "",
    val half: Boolean = false,
    val templateVersion: String = "",
    val templateHash: String = "",
    val snapshotHash: String = "",
    val course: CourseDto,
    val follow: List<JsonElement> = emptyList(),
    val notes: List<JsonElement> = emptyList(),
    val checks: List<PreSessionCheckDto> = emptyList(),
    /** 服务端照本人播放偏好排出的时间轴总长（分钟，向上取整）；没有就不写时长。 */
    val minutes: Int? = null,
    /** 练完页能标"当场退回"的动作（itemIndex）；null 是旧服务端没给。 */
    val revertible: List<Int>? = null,
    val motionHashes: Map<String, String> = emptyMap(),
) {
    fun followLines(): List<String> = follow.mapNotNull(::formatNoteElement)
    fun noteLines(): List<String> = notes.mapNotNull(::formatNoteElement)

    /** 照成品做的项：名字和原因分开（名字连成一行，原因去重后逐条写）。 */
    fun followItems(): List<Pair<String, String>> = follow.mapNotNull { el ->
        when (el) {
            is JsonPrimitive -> el.content.takeIf { it.isNotBlank() }?.let { it to "" }
            is JsonObject -> {
                val name = (el["name"] as? JsonPrimitive)?.content.orEmpty()
                val reason = (el["reason"] as? JsonPrimitive)?.content.orEmpty()
                if (name.isBlank() && reason.isBlank()) null else name to reason
            }
            else -> null
        }
    }

    companion object {
        private fun formatNoteElement(el: JsonElement): String? = when (el) {
            is JsonPrimitive -> el.content.takeIf { it.isNotBlank() }
            is JsonObject -> {
                val name = el["name"]?.jsonPrimitive?.content ?: el["label"]?.jsonPrimitive?.content ?: ""
                val reason = el["reason"]?.jsonPrimitive?.content ?: el["text"]?.jsonPrimitive?.content ?: el["detail"]?.jsonPrimitive?.content ?: ""
                listOf(name, reason).filter { it.isNotBlank() }.joinToString("：").ifBlank { null }
            }
            else -> null
        }
    }
}

@Serializable
data class ManualStandDto(
    val exercise: String, val name: String, val sets: Int, val reps: Int, val rest: Int,
    val down: Int, val cues: CuesDto, val quote: List<String>,
)
