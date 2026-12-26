package com.yangxia.app.data

import com.yangxia.app.network.VOICE_WAV_BYTES
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.ExplainViewDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.security.validId
import com.yangxia.app.storage.CachedCourseEntity
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.add
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import kotlin.math.abs

private const val NARRATION_HASH = "de39d9bff0248704437dda46ebca90ef931ba8a6b6bfc37afa2719990d9da5a6"
private const val CUES_HASH = "fd0f354e5d0c0ecc61274100ed0d1cc2930333e4f19419bb3af742a61b261d4a"
private val products = mapOf(
    "18-39岁-居家版" to "a18", "18-39岁-纯徒手版" to "a18",
    "40-64岁-居家版" to "a40", "40-64岁-纯徒手版" to "a40",
)
private val digestPattern = Regex("[0-9a-f]{64}")

internal fun voiceHash(bytes: ByteArray) = MessageDigest.getInstance("SHA-256")
    .digest(bytes).joinToString("") { "%02x".format(it) }

internal fun VoiceBinding.matches(row: CachedCourseEntity): Boolean =
    row.status == "active" && row.day == "A" && row.week == 1 && row.part == 1 && row.parts == 1 &&
        !row.half && row.variant.isEmpty() && row.courseRecordId == courseRecordId &&
        row.batchId == batchId && row.snapshotHash == snapshotHash &&
        listOf(courseRecordId, batchId, snapshotHash, revision, permission).all(::validId) &&
        itemIndex == 0 && phaseGroup == "ex-0-explain" && narrationHash == NARRATION_HASH &&
        digestPattern.matches(digest)

/** 与服务端的受控稿本逐项对应。相同的动作名、同样长的讲解都不足以认定可以使用录音。 */
internal fun CourseDto.hasRecordedWindow(): Boolean {
    val s = source
    val c = coaching ?: return false
    val explain = c.explain ?: return false
    if (edited == true || s.plan != "yangxia.plans/1" || s.templates != "v2026.12.13" || products[s.product] != age ||
        s.week != 1 || s.day != "A" || s.phase != "起始" || s.type != "标准" || s.half == true ||
        !s.variant.isNullOrEmpty() || c.training != true || c.part != null || explain.charsPerSecond != 4.0) return false
    val item = blocks.firstOrNull()?.takeIf { it.kind == "sets" }?.items?.firstOrNull() ?: return false
    val tempo = item.tempo ?: return false
    if (item.exercise != "squat" || item.name != "徒手深蹲" || item.mode != "reps" || item.perSide ||
        item.alternate != null || tempo.start != "down" || tempo.up != 1.0 || tempo.down != 2.0 ||
        tempo.top != null || tempo.bottom != null) return false
    val cues = item.cues ?: return false
    val fingerprint = buildJsonArray {
        add(cues.breath); add(cues.how); add(cues.points); add(cues.errors); add(cues.force)
        for (r in explain.reminders.orEmpty()) add(buildJsonArray { add(r.id); add(r.at); add(r.text) })
    }
    return voiceHash(fingerprint.toString().toByteArray()) == CUES_HASH
}

/** 本机 QuickJS 和预计算都验实际播放计划，防止读到换版前的时间轴。 */
internal fun VoiceBinding.matchesPlan(plan: PlayerPlanResultDto): Boolean {
    if (!plan.course.hasRecordedWindow()) return false
    val events = plan.timeline.events
    val first = events.indexOfFirst { it.phaseGroup == phaseGroup }
    if (first < 0 || first + 50 > events.size || events.count { it.phaseGroup == phaseGroup } != 50) return false
    val start = events[first]
    val end = events.getOrNull(first + 50)?.time ?: plan.timeline.totalDuration
    if (abs(end - start.time - 50.0) >= 0.00001) return false
    if (voiceHash(start.narration.orEmpty().toByteArray()) != NARRATION_HASH) return false
    return (0 until 50).all { n ->
        val e = events[first + n]
        e.phaseGroup == phaseGroup && e.state == "explain" && e.itemIndex == itemIndex &&
            e.view.explain == ExplainViewDto(itemIndex, 50 - n, 50) &&
            e.voice.isNullOrBlank() && e.voiceTokens.isNullOrEmpty() && e.voiceVolScale == 1.0 &&
            e.cueType == (if (n == 0) "intro-cue" else "none") && e.breathPluck == null &&
            e.beatDur == 1.0 && abs(e.time - start.time - n) < 0.00001 && (n == 0 || e.narration.isNullOrEmpty())
    }
}

/** 发布通道只传规范整段稿，拒绝缺标记的通用 WAV、分段、转码、额外元数据和坏长度。 */
internal fun isVoiceWav(bytes: ByteArray, digest: String): Boolean {
    if (bytes.size != VOICE_WAV_BYTES || voiceHash(bytes) != digest) return false
    val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    fun tag(value: String) = value.all { b.get().toInt() == it.code }
    if (!tag("RIFF") || b.int != bytes.size - 8 || !tag("WAVEfmt ") || b.int != 16 ||
        b.short.toInt() != 1 || b.short.toInt() != 1 || b.int != 44_100 || b.int != 88_200 ||
        b.short.toInt() != 2 || b.short.toInt() != 16 || !tag("yxsg") || b.int != 10 ||
        !tag("T022-r1/00data") || b.int != 4_410_000) return false
    val windows = listOf(0, 6, 18, 30, 35, 40, 43, 49)
    for ((from, end) in windows.zipWithNext()) {
        val audible = (from * 44_100 until end * 44_100 step 4_410).any { start ->
            var energy = 0L
            for (sample in start until start + 4_410) {
                val amplitude = b.getShort(62 + 2 * sample).toInt()
                energy += amplitude * amplitude
            }
            energy >= 1e-7 * 4_410 * 32_768 * 32_768
        }
        if (!audible) return false
    }
    return (bytes.size - 88_200 until bytes.size).all { bytes[it].toInt() == 0 }
}
