package com.yangxia.app.service

import java.io.InputStream
import java.security.MessageDigest
import kotlin.math.abs

internal enum class PreviewTrack(val title: String, seconds: Int) {
    JOURNAL("睡前三行日记", 180),
    SCAN("睡前身体扫描", 600),
    MORNING("晨间呼吸锚定", 240),
    A("试听甲", 180),
    B("试听乙", 180);

    val length = seconds * 1000
    val blind get() = this == A || this == B
    val file get() = "$title.mp3"

    // 只在有方向音的窗口内退回本轮开头。说明、收尾和书写留白均按原位置续听。
    fun resumeAt(position: Int): Int {
        val start = when {
            blind -> 0
            this == MORNING -> 50_000
            else -> return position
        }
        return if (position in start until start + 180_000)
            position - (position - start) % 10_000 else position
    }

    fun acceptsDuration(ms: Long) = ms in 1..610_000 && abs(ms - length) <= 150
}

internal data class PreviewCue(val start: Int, val end: Int, val text: String)
internal data class PreviewClip(
    val track: PreviewTrack,
    val captions: List<PreviewCue> = emptyList(),
    val ready: Boolean = false,
) {
    fun subtitle(ms: Int): String {
        if (track.blind || ms !in 0 until track.length) return ""
        captions.firstOrNull { ms in it.start until it.end }?.let { return it.text }
        return when {
            track == PreviewTrack.SCAN && ms >= 520_000 -> "音乐渐弱"
            track == PreviewTrack.JOURNAL && ms in 23_000 until 165_000 -> "留给你写"
            else -> ""
        }
    }
}

/** 清单随本机已核成片一同提供，只用于检查传输和配套，不能代替听辨或录音授权。 */
internal object PreviewPack {
    private val line = Regex("([0-9a-f]{64})  (.+)")
    private val time = Regex("""00:([0-5]\d):([0-5]\d),(\d{3})""")
    private val files = PreviewTrack.entries.flatMap {
        if (it.blind) listOf(it.file) else listOf(it.file, it.title + ".srt")
    }.toSet()

    private fun stamp(text: String): Int {
        val (_, min, sec, ms) = requireNotNull(time.matchEntire(text)).groupValues
        return min.toInt() * 60_000 + sec.toInt() * 1000 + ms.toInt()
    }

    private fun starts(track: PreviewTrack): List<Int> = when (track) {
        PreviewTrack.JOURNAL -> listOf(1, 12, 23, 65, 115, 165)
        PreviewTrack.SCAN -> listOf(1, 11, 21, 32, 44) + (60..500 step 20)
        PreviewTrack.MORNING -> listOf(1, 11, 19, 26, 32, 39, 45) +
            (50..220 step 10).flatMap { listOf(it, it + 4) } + 231
        else -> emptyList()
    }

    internal fun parse(track: PreviewTrack, srt: String): List<PreviewCue> {
        val starts = starts(track)
        val blocks = srt.trim().replace("\r\n", "\n").split("\n\n")
        require(blocks.size == starts.size)
        return blocks.mapIndexed { i, block ->
            val parts = block.lines()
            require(parts.size == 3 && parts[0] == (i + 1).toString() && parts[2].isNotBlank())
            val range = parts[1].split(" --> ")
            require(range.size == 2)
            val start = stamp(range.first())
            val end = stamp(range.last())
            val limit = starts.getOrNull(i + 1)?.times(1000) ?: if (track == PreviewTrack.SCAN) 520_000 else track.length
            require(start == starts[i] * 1000 && end in start + 1..limit)
            if (track == PreviewTrack.MORNING && start in 50_000 until 230_000) {
                val up = start % 10_000 == 0
                require(end == start + (if (up) 4000 else 6000))
                require(parts[2] == if (up) "［上行音］鼻吸气" else "［下行音］呼气")
            }
            PreviewCue(start, end, parts[2])
        }
    }

    private fun manifest(input: InputStream): Map<String, String> {
        val entries = linkedMapOf<String, String>()
        input.bufferedReader().useLines { lines ->
            lines.forEach {
                val (_, hash, name) = requireNotNull(line.matchEntire(it)).groupValues
                require(name in files && entries.put(name, hash) == null)
            }
        }
        return entries
    }

    /** 不解压到用户目录，也不把长音轨读进内存。允许单篇丢失，盲听必须成对且不同。 */
    fun load(open: (String) -> InputStream, duration: (String) -> Long): Map<PreviewTrack, PreviewClip> {
        val expected = runCatching { manifest(open("SHA256SUMS")) }.getOrDefault(emptyMap())
        fun valid(name: String): Boolean = runCatching {
            val hash = expected[name] ?: return false
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(32 * 1024)
            var size = 0
            val limit = if (name.endsWith(".srt")) 32 * 1024 else 32 * 1024 * 1024
            open(name).use { input ->
                while (true) {
                    val n = input.read(buffer)
                    if (n < 0) break
                    size += n
                    require(size <= limit)
                    digest.update(buffer, 0, n)
                }
            }
            size > 0 && hash == digest.digest().joinToString("") { "%02x".format(it) }
        }.getOrDefault(false)

        val clips = PreviewTrack.entries.associateWith { track ->
            val srt = track.title + ".srt"
            val cues = if (!track.blind && valid(srt)) runCatching {
                open(srt).bufferedReader().use { parse(track, it.readText()) }
            }.getOrNull().orEmpty() else emptyList()
            PreviewClip(track, cues, (track.blind || cues.isNotEmpty()) && valid(track.file) &&
                runCatching { track.acceptsDuration(duration(track.file)) }.getOrDefault(false))
        }
        val blind = PreviewTrack.entries.filter { it.blind }
        if (blind.all { clips.getValue(it).ready } && blind.map { expected[it.file] }.distinct().size == 2) return clips
        return clips.mapValues { (track, clip) -> if (track.blind) PreviewClip(track) else clip }
    }
}
