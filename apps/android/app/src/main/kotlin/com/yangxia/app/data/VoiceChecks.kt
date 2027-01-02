package com.yangxia.app.data

import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.player.CourseBlockDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.ExplainViewDto
import com.yangxia.app.player.PlayerPlanResultDto
import com.yangxia.app.security.validId
import com.yangxia.app.storage.CachedCourseEntity
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import kotlin.math.abs

private val digestPattern = Regex("[0-9a-f]{64}")

internal fun voiceHash(bytes: ByteArray) = MessageDigest.getInstance("SHA-256")
    .digest(bytes).joinToString("") { "%02x".format(it) }

internal fun VoiceBinding.sameVoice(tone: String?, content: String?, compat: String?, activeRevision: String?): Boolean =
    pairingId != null && validId(pairingId) && shortRevision != null && shortRevision == activeRevision && validId(shortRevision) &&
        tone != null && requestedTimbre == tone && content != null && shortContentId == content &&
        compat != null && shortCompatId == compat && digestPattern.matches(content) && digestPattern.matches(compat)

internal fun VoiceBinding.specOrNull(): VoiceScriptSpec? =
    VoiceScripts.byId(scriptId)?.takeIf { wavBytes == it.wavBytes && narrationHash == it.match.narrationHash }

internal fun VoiceBinding.matches(row: CachedCourseEntity): Boolean {
    val spec = specOrNull() ?: return false
    val m = spec.match
    return row.status == "active" &&
        (m.day == null || row.day == m.day) &&
        (m.week == null || row.week == m.week) &&
        row.part == 1 && row.parts == 1 &&
        !row.half && row.variant.isEmpty() &&
        row.courseRecordId == courseRecordId &&
        row.batchId == batchId &&
        row.snapshotHash == snapshotHash &&
        listOf(courseRecordId, batchId, snapshotHash, revision, permission).all(::validId) &&
        itemIndex >= 0 &&
        phaseGroup == "ex-$itemIndex-explain" &&
        digestPattern.matches(digest)
}

private fun itemMatchesSpec(course: CourseDto, block: CourseBlockDto, item: CourseItemDto, spec: VoiceScriptSpec): Boolean {
    val s = course.source
    val c = course.coaching ?: return false
    val explain = c.explain ?: return false
    val m = spec.match
    if (s.plan != m.planFormat || s.templates != m.templatesVersion || m.approvedProducts[s.product] != course.age ||
        (m.week != null && s.week != m.week) || (m.day != null && s.day != m.day) ||
        s.phase != m.phase || s.type != m.segmentType || block.kind != m.blockKind ||
        item.exercise != m.exercise || item.name != m.exerciseName || item.mode != m.mode ||
        item.perSide != m.perSide || (item.alternate != null) != m.alternate
    ) return false
    if (m.tempoStart != null) {
        val tempo = item.tempo ?: return false
        if (tempo.start != m.tempoStart || tempo.up != m.tempoUp || tempo.down != m.tempoDown ||
            tempo.top != m.tempoTop || tempo.bottom != m.tempoBottom
        ) return false
    } else if (item.tempo != null) {
        return false
    }
    val cues = item.cues ?: return false
    val fingerprint = buildJsonArray {
        add(cues.breath); add(cues.how); add(cues.points); add(cues.errors); add(cues.force)
        for (r in explain.reminders.orEmpty()) add(buildJsonArray { add(r.id); add(r.at); add(r.text) })
    }
    return voiceHash(fingerprint.toString().toByteArray()) == m.cuesHash
}

/** 与服务端的受控稿本注册表逐项对应。相同的动作名、同样长的讲解都不足以认定可以使用录音。 */
internal fun CourseDto.matchedVoiceWindows(): List<Pair<Int, VoiceScriptSpec>> {
    val s = source
    val c = coaching ?: return emptyList()
    val explain = c.explain ?: return emptyList()
    if (edited == true || s.half == true || !s.variant.isNullOrEmpty() ||
        c.training != true || c.part != null || explain.charsPerSecond != 4.0
    ) return emptyList()
    val scripts = VoiceScripts.all()
    val hits = mutableListOf<Pair<Int, VoiceScriptSpec>>()
    var flatIndex = 0
    for (block in blocks) {
        for (item in block.items) {
            val matched = scripts.firstOrNull { itemMatchesSpec(this, block, item, it) }
            if (matched != null) hits.add(flatIndex to matched)
            flatIndex++
        }
    }
    return hits
}

internal fun CourseDto.hasRecordedWindow(): Boolean = matchedVoiceWindows().isNotEmpty()

/** 本机 QuickJS 和预计算都验实际播放计划，防止读到换版前的时间轴。 */
internal fun VoiceBinding.matchesPlan(plan: PlayerPlanResultDto): Boolean {
    val spec = specOrNull() ?: return false
    if (plan.course.matchedVoiceWindows().none { (idx, s) -> idx == itemIndex && s.scriptId == spec.scriptId }) {
        return false
    }
    val total = spec.totalSeconds
    val events = plan.timeline.events
    val first = events.indexOfFirst { it.phaseGroup == phaseGroup }
    if (first < 0 || first + total > events.size || events.count { it.phaseGroup == phaseGroup } != total) return false
    val start = events[first]
    val end = events.getOrNull(first + total)?.time ?: plan.timeline.totalDuration
    if (abs(end - start.time - total.toDouble()) >= 0.00001) return false
    if (voiceHash(start.narration.orEmpty().toByteArray()) != spec.match.narrationHash) return false
    return (0 until total).all { n ->
        val e = events[first + n]
        e.phaseGroup == phaseGroup && e.state == "explain" && e.itemIndex == itemIndex &&
            e.view.explain == ExplainViewDto(itemIndex, total - n, total) &&
            e.voice.isNullOrBlank() && e.voiceTokens.isNullOrEmpty() && e.voiceVolScale == 1.0 &&
            e.cueType == (if (n == 0) "intro-cue" else "none") && e.breathPluck == null &&
            e.beatDur == 1.0 && abs(e.time - start.time - n) < 0.00001 && (n == 0 || e.narration.isNullOrEmpty())
    }
}

/** 发布通道只传规范整段稿，拒绝缺标记的通用 WAV、分段、转码、额外元数据和坏长度。 */
internal fun isVoiceWav(bytes: ByteArray, digest: String, scriptId: String = VoiceScripts.DEFAULT_SCRIPT_ID): Boolean {
    val spec = VoiceScripts.byId(scriptId) ?: return false
    if (bytes.size != spec.wavBytes || voiceHash(bytes) != digest) return false
    val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    fun tag(value: String) = value.all { b.hasRemaining() && b.get().toInt() == it.code }
    if (!tag("RIFF") || b.int != bytes.size - 8 || !tag("WAVEfmt ") || b.int != 16 ||
        b.short.toInt() != 1 || b.short.toInt() != 1 ||
        b.int != VoiceScriptSpec.SAMPLE_RATE || b.int != VoiceScriptSpec.SAMPLE_RATE * 2 ||
        b.short.toInt() != 2 || b.short.toInt() != 16 ||
        !tag("yxsg") || b.int != spec.tagBytes || !tag(spec.yxsgTag)
    ) return false
    if (spec.tagPad == 1 && (!b.hasRemaining() || b.get().toInt() != 0)) return false
    if (!tag("data") || b.int != spec.pcmBytes) return false

    val sr = VoiceScriptSpec.SAMPLE_RATE
    val step = sr / 10
    for ((from, end) in spec.cuts.zipWithNext()) {
        val audible = (from * sr until end * sr step step).any { start ->
            var energy = 0L
            for (sample in start until start + step) {
                val amplitude = b.getShort(spec.pcmOffset + 2 * sample).toInt()
                energy += amplitude * amplitude
            }
            energy >= 1e-7 * step * 32_768 * 32_768
        }
        if (!audible) return false
    }
    return (spec.pcmOffset + spec.tailStart * sr * 2 until bytes.size).all { bytes[it].toInt() == 0 }
}
