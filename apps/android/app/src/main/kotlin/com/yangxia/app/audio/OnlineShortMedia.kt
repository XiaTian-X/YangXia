package com.yangxia.app.audio

import android.content.Context
import kotlinx.serialization.json.Json
import java.io.DataInputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.util.zip.GZIPInputStream
import kotlin.math.abs

// 与 scripts/voice-pack-fingerprint.ts 的固定序列一致，测试同时对照原始合成基线。
internal const val SHORT_COMPAT_ID = "22f8f1255793cb8ed503ec632a8aa6a3fabcce67416e1c284155a64e6a7f56e6"
private const val RATE = 22_050
private val limits = sortedMapOf(
    "0" to 5785, "1" to 6434, "2" to 7001, "3" to 7107, "4" to 6747, "5" to 6893, "6" to 7010,
    "7" to 6876, "8" to 6662, "9" to 7130, "10" to 6664, "10_short" to 4079, "百" to 5816,
    "下" to 5491, "下一项" to 16219, "休息" to 10404, "全部完成" to 20356, "准备" to 10777,
    "吸" to 6667, "呼" to 6653, "开始" to 11188, "慢呼气" to 16910, "最后三次" to 21610,
    "本组完成" to 20354, "深吸气" to 16911, "秒" to 6080, "组" to 5601,
)
private val phraseParts = buildMap {
    fun digits(n: Int): List<String> = when {
        n <= 10 -> listOf(n.toString())
        n == 100 -> listOf("1", "百")
        n > 100 -> listOf("1", "百") + digits(n - 100)
        n < 20 -> listOf("10_short", (n % 10).toString())
        n % 10 == 0 -> listOf((n / 10).toString(), "10")
        else -> listOf((n / 10).toString(), "10_short", (n % 10).toString())
    }

    for (n in (11..30) + listOf(35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 120, 150, 180)) put("phrase:$n", digits(n))
    for (n in listOf(5, 10, 15, 20, 30, 45, 60, 90)) put("phrase:${n}秒", digits(n) + "秒")
    for (n in listOf(15, 30, 45, 60, 90, 120)) put("phrase:休息 $n 秒", listOf("休息") + digits(n) + "秒")
    put("phrase:准备下一组", listOf("准备", "下", "1", "组"))
    put("phrase:准备下一项", listOf("准备", "下一项"))
}

private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()

private fun category(id: String) = when {
    id.startsWith("tok:") && id.removePrefix("tok:") in limits -> "voice"
    id in phraseParts -> "phrase"
    id.matches(Regex("(cue|breath)_[a-z0-9_]+")) -> "cue"
    else -> error("未知短口令")
}

private fun checkSignal(samples: ShortArray) {
    val threshold = maxOf(100.0, samples.maxOf { abs(it.toInt()) } * 0.01)
    require(samples.indexOfFirst { abs(it.toInt()) >= threshold } in 0..2205)
    require(samples.count { abs(it.toInt()) >= threshold } >= 441)
}

/** 与容器、排序和版本无关。严格词表只包含基本汉字和 ASCII，故自然排序等于 UTF-8 字节序。 */
internal fun checkedShortAudio(bank: ShortVoiceBank, timbre: String): OnlineShortAudio {
    require(timbre == "male" || timbre == "female")
    return fingerprintShortAudio(bank)
}

// 旧根资源没有音色名。内容仍按同一套目录、采样与时窗检查，绝不拿音色名生成摘要。
internal fun fingerprintShortAudio(bank: ShortVoiceBank): OnlineShortAudio {
    require(bank.sampleRate == RATE && bank.clips.size in 43..92)
    val upper = limits.entries.joinToString(",", "[", "]") { "[\"tok:${it.key}\",${it.value}]" }
    val speech = mutableListOf<String>()
    val cues = mutableListOf<String>()
    val clips = bank.clips
    require(limits.keys.all { "tok:$it" in clips })
    for ((id, samples) in clips.toSortedMap()) {
        val kind = category(id)
        when (kind) {
            "voice" -> {
                require(samples.size <= limits.getValue(id.removePrefix("tok:")))
                checkSignal(samples)
            }
            "phrase" -> {
                val budget = phraseParts.getValue(id).fold(0) { total, key ->
                    val n = clips.getValue("tok:$key").size
                    total + n - minOf(265, minOf(total, n) / 2)
                }
                require(samples.size <= budget)
                checkSignal(samples)
            }
        }
        val bytes = ByteBuffer.allocate(samples.size * 2).order(ByteOrder.LITTLE_ENDIAN)
        bytes.asShortBuffer().put(samples)
        val row = "[\"$id\",\"$kind\",${samples.size},\"${sha(bytes.array())}\"]"
        if (kind == "cue") cues.add(row) else speech.add(row)
    }
    require(cues.size == 16)
    val compat = """["yx.short.compat/1","training-27-49/1","cosine-12ms-v1","android-beat/1",$upper,[${cues.joinToString(",")}]]"""
    require(sha(compat.toByteArray()) == SHORT_COMPAT_ID)
    val content = """["yx.short.content/1",22050,1,16,"LE",[${speech.joinToString(",")}]]"""
    return OnlineShortAudio(bank, sha(content.toByteArray()), SHORT_COMPAT_ID)
}

// 下载清单只含三层对象，限制字段类型。不能让 JSON 解码器把重复键（含等价转义）覆盖。
private fun strictIndex(bytes: ByteArray): AudioIndex {
    val text = bytes.decodeToString(throwOnInvalidSequence = true)
    val keys = mutableListOf<MutableSet<String>>()
    var i = 0
    while (i < text.length) {
        when (text[i++]) {
            '{' -> {
                require(keys.size < 3)
                keys.add(mutableSetOf())
            }
            '}' -> keys.removeAt(keys.lastIndex)
            '[', ']' -> error("索引不是表")
            '"' -> {
                val start = i - 1
                while (i < text.length && text[i] != '"') i += if (text[i] == '\\') 2 else 1
                require(i < text.length && i - start <= 1024)
                val end = ++i
                while (i < text.length && text[i].isWhitespace()) i++
                if (text.getOrNull(i) == ':') {
                    val field = Json.decodeFromString<String>(text.substring(start, end))
                    require(keys.last().add(field))
                    i++
                    while (i < text.length && text[i].isWhitespace()) i++
                    when {
                        keys.size == 2 || field == "entries" -> require(text.getOrNull(i) == '{')
                        field in listOf("schema", "category", "timbre", "pcmSha256", "voicePack") -> require(text.getOrNull(i) == '"')
                        else -> require(i < text.length && text[i] in '0'..'9')
                    }
                }
            }
        }
    }
    return Json.decodeFromString(AudioIndex.serializer(), text)
}

/** 仅在 IO 线程验证解码。传输文件、授权、课件对应关系由持有引用的同步层独立核对。 */
internal fun decodeOnlineShort(manifest: ByteArray, gzip: ByteArray, timbre: String): OnlineShortAudio {
    require(manifest.size in 1..1_048_576 && gzip.size in 1..(16_777_216 - manifest.size - 4))
    val m = strictIndex(manifest)
    require(m.timbre == timbre && m.schema == "yangxia.android-audio/1" && m.sampleRate == RATE &&
        m.channels == 1 && m.bitDepth == 16 && m.cueCount == 16 && m.voiceCount == 27)
    require(m.voicePack == null || m.voicePack.matches(Regex("[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}")))
    val count = m.phraseCount ?: 0
    require(count in 0..49 && m.entries.size == 43 + count)
    val total = requireNotNull(m.totalSamples)
    require(total in 1..4_000_000)
    require(m.totalDurationSec == null || abs(m.totalDurationSec - total.toDouble() / RATE) <= 0.005001)
    val data = DataInputStream(GZIPInputStream(gzip.inputStream())).use { stream ->
        ByteArray(2 * total).also {
            stream.readFully(it)
            require(stream.read() == -1)
        }
    }
    require(sha(data) == m.pcmSha256)
    val clips = mutableMapOf<String, ShortArray>()
    var cursor = 0
    for ((id, entry) in m.entries.entries.sortedBy { it.value.offsetSamples }) {
        require(entry.category == category(id) && entry.offsetSamples == cursor && entry.lengthSamples in 1..(total - cursor))
        clips[id] = OfflineAudioMixer.decodeLittleEndianPcm16(data, cursor, entry.lengthSamples)
        cursor += entry.lengthSamples
    }
    require(cursor == total)
    return checkedShortAudio(ShortVoiceBank(clips, timbre = timbre, embedded = true), timbre)
}

internal fun verifyOnlineShort(context: Context, manifest: ByteArray, gzip: ByteArray, timbre: String): OnlineShortAudio {
    val audio = decodeOnlineShort(manifest, gzip, timbre)
    val root = shortVoiceLibrary(context).baseline
    require(root.sampleRate == RATE)
    for ((id, samples) in audio.bank.clips) {
        if (category(id) == "cue") require(samples.contentEquals(root.clips[id]))
    }
    return audio
}

internal fun bundledShortAudio(context: Context, timbre: String): OnlineShortAudio? =
    shortVoiceLibrary(context).bundled(timbre)
