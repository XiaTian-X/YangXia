package com.yangxia.app.data

import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.player.TimelineEventDto
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject

/** 只检查开练前的来源及播报结构。旧课和已经开练的断点不升级。 */
internal fun PlayerPlanResultDto.matchesCoursePlayback(original: CourseDto, raw: String?): Boolean {
    if (course != original || !effectiveSettings.matchesPlayback(original, raw)) return false
    val co = original.coaching
    val mode = co?.speech ?: return speech == null && timeline.events.none { it.voice2 != null || it.screenCount != null }
    if (mode != "digits" && mode != "separate") return false
    val prefs = if (raw.isNullOrBlank()) null else Json.parseToJsonElement(raw).jsonObject
    val expected = if (prefs?.containsKey("breathLead") == true) "separate" else mode
    if (speech != expected || timeline.events.none { it.state == "action" }) return false
    val training = co.training == true
    if (training && (mode != "separate" || co.prefs?.get("breathLead") != PlaybackPreferences.ALL ||
            co.prefs?.get("breathAfter") != JsonPrimitive("pluck"))) return false
    // 同一个 2 可能来自课程，也可能是本人刚选的前两次，不能只比次数。
    val lead = if (training) PlaybackPreferences.ALL else
        prefs?.get("breathLead") ?: co.prefs?.get("breathLead") ?: JsonPrimitive(2)
    if (lead != effectiveSettings.breathLead) return false
    val protected = co.floor == "pluck" || original.age == "a65"
    if ((training || protected && lead != PlaybackPreferences.ALL) && effectiveSettings.breathAfter != "pluck") return false
    val leadLimit = when {
        speech == "digits" -> 0
        lead == PlaybackPreferences.ALL -> Int.MAX_VALUE
        else -> (lead as? JsonPrimitive)?.intOrNull ?: return false
    }
    val items = original.allItems()
    return timeline.events.all { e ->
        e.matchesSpeech(leadLimit, effectiveSettings.countTiming == "on-rep") &&
            (!e.isTimedMode || e.timedSignalMatches(items.getOrNull(e.itemIndex)?.duration))
    }
}

// “4、2”并非所有时长的换气位置。只核实际动作每两秒的换气点，不从数字或提示文字猜方向。
private fun TimelineEventDto.timedSignalMatches(duration: Int?): Boolean {
    if (state != "action") return true
    val left = view.secLeft ?: return false
    if (duration == null || left !in 0..duration) return false
    if (left == 0) return view.done
    val elapsed = duration - left
    if (elapsed % 2 == 1) return !view.lead && breathPluck == null
    val direction = if (elapsed % 4 == 0) "exhale" else "inhale"
    if (view.breath != direction) return false
    if (!view.lead) return breathPluck?.direction == direction && !breathPluck.isRestPhase
    val word = if (direction == "inhale") "吸" else "呼"
    return voice == word && voiceTokens == listOf(word) && breathPluck == null
}

private fun TimelineEventDto.matchesSpeech(leadLimit: Int, countOnRep: Boolean): Boolean {
    if (state != "action") return voice2 == null && screenCount == null
    if (isTimedMode) {
        if (voice2 != null || screenCount != null) return false
        val left = view.secLeft ?: return false
        if (left in 1..5) return voice == left.toString() && matchesCount(voiceTokens, left)
        return true
    }
    if (view.lead) {
        val word = when (view.breath) {
            "inhale" -> "吸"
            "exhale" -> "呼"
            else -> return false
        }
        if (leadLimit == 0 || voice != word || voiceTokens != listOf(word) || breathPluck != null) return false
    }
    // 做完时报数的交替动作，显示的是刚完成的一侧。开始时报数的额外收尾拍不再计次。
    val countBeat = isCountJumpBeat && !view.sideSwitch && (!view.done || countOnRep)
    if (!countBeat || screenCount != null) {
        if (voice2 != null || (!view.lead && voice != null && voice !in listOf("本组完成", "全部完成"))) return false
        if (!view.lead && !voiceTokens.isNullOrEmpty() && voiceTokens != listOf(voice)) return false
        if (!countBeat) return screenCount == null
        return screenCount == view.rep?.n && screenCount != null && screenCount in 1..leadLimit
    }
    val n = view.rep?.n ?: return false
    if (n <= leadLimit || view.lead) return false
    val second = voice2
    if (second != null && (!isSetFinalRep || second.text != "本组完成" || second.tokens != listOf("本组完成") ||
            second.delay !in 0.2..1.0)) return false
    if (voice == n.toString()) return matchesCount(voiceTokens, n)
    // 原收尾留白不足时，核心库可保留未领呼的整句。
    return second == null && isSetFinalRep && voice == "$n，本组完成" &&
        voiceTokens?.lastOrNull() == "本组完成" && matchesCount(voiceTokens.dropLast(1), n)
}

/** 只核对收到的数字词元与屏幕计数，不用本机文字重新生成口令。 */
private fun matchesCount(tokens: List<String>?, n: Int): Boolean {
    if (tokens.isNullOrEmpty() || n !in 1..999) return false
    if (n <= 10) return tokens.singleOrNull() == n.toString()
    val hundreds = n / 100
    var i = 0
    if (hundreds > 0) {
        if (tokens.getOrNull(i++) != hundreds.toString() || tokens.getOrNull(i++) != "百") return false
        if (n % 100 == 0) return i == tokens.size
        if (n % 100 < 10) return tokens.getOrNull(i++) == "0" && tokens.getOrNull(i++) == (n % 10).toString() && i == tokens.size
    }
    val tens = n / 10 % 10
    if ((hundreds > 0 || tens > 1) && tokens.getOrNull(i++) != tens.toString()) return false
    if (n % 10 == 0 && tens > 1) return tokens.getOrNull(i++) == "10" && i == tokens.size
    if (tokens.getOrNull(i++) != "10_short") return false
    return (n % 10 == 0 || tokens.getOrNull(i++) == (n % 10).toString()) && i == tokens.size
}
