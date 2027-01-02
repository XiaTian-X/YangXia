package com.yangxia.app.audio

import android.content.Context
import android.content.res.AssetManager
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.DataInputStream
import java.io.FileNotFoundException
import java.io.InputStream
import java.security.MessageDigest
import java.util.zip.GZIPInputStream

@Serializable
internal class ClipEntry(val offsetSamples: Int, val lengthSamples: Int, val category: String)

@Serializable
internal class AudioIndex(
    val entries: Map<String, ClipEntry>,
    val sampleRate: Int? = null,
    val schema: String? = null,
    val channels: Int? = null,
    val bitDepth: Int? = null,
    val totalSamples: Int? = null,
    val totalDurationSec: Double? = null,
    val voicePack: String? = null,
    val cueCount: Int? = null,
    val voiceCount: Int? = null,
    val phraseCount: Int? = null,
    val timbre: String? = null,
    val pcmSha256: String? = null,
)

internal class ShortVoiceBank(
    val clips: Map<String, ShortArray>,
    val sampleRate: Int = OfflineAudioMixer.DEFAULT_SAMPLE_RATE,
    val timbre: String? = null,
    val embedded: Boolean = false,
) {
    fun useOffline(forceOffline: Boolean, chineseAvailable: Boolean, narrating: Boolean) =
        embedded || forceOffline || !chineseAvailable || narrating
}

/** 只缓存随当前 APK 安装的静态采样。试听和跟练各自持有选择，不在进程里共享当前音色。 */
internal class ShortVoiceLibrary(private val open: (String) -> InputStream) {
    private val json = Json { ignoreUnknownKeys = true }

    private fun index(dir: String): AudioIndex? {
        val stream = try {
            open("$dir/audio_manifest.json")
        } catch (_: FileNotFoundException) {
            return null
        }
        return stream.bufferedReader().use { json.decodeFromString(AudioIndex.serializer(), it.readText()) }
    }

    // aapt 可去掉 .gz 并解压，也可能保留原文件。按索引限定解压量并读到结尾校验 gzip。
    private fun pcm(dir: String, samples: Int): ByteArray {
        require(samples in 1..4_000_000)
        val src = try {
            open("$dir/audio_pcm")
        } catch (_: FileNotFoundException) {
            open("$dir/audio_pcm.gz")
        }
        return src.buffered().use { stream ->
            stream.mark(2)
            val gz = stream.read() == 0x1f && stream.read() == 0x8b
            stream.reset()
            DataInputStream(if (gz) GZIPInputStream(stream) else stream).use { decoded ->
                ByteArray(samples * 2).also {
                    decoded.readFully(it)
                    require(decoded.read() == -1)
                }
            }
        }
    }

    private fun decode(dir: String, m: AudioIndex, verify: Boolean): Map<String, ShortArray> {
        var pos = 0
        for (e in m.entries.values.sortedBy { it.offsetSamples }) {
            require(e.offsetSamples == pos && e.lengthSamples in 1..(4_000_000 - pos))
            pos += e.lengthSamples
        }
        val bytes = pcm(dir, pos)
        if (verify) {
            require(m.totalSamples == pos)
            require(MessageDigest.getInstance("SHA-256").digest(bytes).toHexString() == m.pcmSha256)
        }
        return m.entries.mapValues { (_, e) ->
            OfflineAudioMixer.decodeLittleEndianPcm16(bytes, e.offsetSamples, e.lengthSamples)
        }
    }

    private val rootIndex by lazy { runCatching { index("audio") }.getOrNull() }

    val baseline: ShortVoiceBank by lazy {
        runCatching {
            val m = requireNotNull(rootIndex)
            ShortVoiceBank(decode("audio", m, false), m.sampleRate ?: OfflineAudioMixer.DEFAULT_SAMPLE_RATE)
        }.getOrElse { ShortVoiceBank(emptyMap()) }
    }

    // 单音色调试版也可能占用根目录。用实际安装的资源判断，不能硬编码发布时的根摘要。
    val rootAudio: OnlineShortAudio? by lazy {
        runCatching {
            val m = requireNotNull(rootIndex)
            require(m.sampleRate == baseline.sampleRate && m.channels == 1 && m.bitDepth == 16)
            val verified = if (m.pcmSha256 != null) decode("audio", m, true) else baseline.clips
            require(verified.all { (id, clip) -> clip.contentEquals(baseline.clips.getValue(id)) })
            val label = m.timbre?.takeIf { m.pcmSha256 != null && (it == "female" || it == "male") }
            fingerprintShortAudio(ShortVoiceBank(baseline.clips, baseline.sampleRate, label))
        }.getOrNull()
    }

    fun localAudio(timbre: String?): OnlineShortAudio? {
        val choice = select(timbre)
        if (choice === baseline) return rootAudio
        return choice.timbre?.let { bundled(it) }
    }

    private fun checked(name: String, m: AudioIndex): ShortVoiceBank {
        require(m.schema == "yangxia.android-audio/1" && m.timbre == name &&
            m.sampleRate == OfflineAudioMixer.DEFAULT_SAMPLE_RATE && m.channels == 1 && m.bitDepth == 16)
        require(m.cueCount == 16 && m.voiceCount == 27 && m.phraseCount == 49 && m.entries.size == 92)
        val root = baseline.clips
        require(baseline.sampleRate == m.sampleRate && root.size == 43 && root.keys.count { it.startsWith("tok:") } == 27)
        val parts = decode("audio/$name", m, true)
        for ((id, original) in root) {
            val samples = parts.getValue(id)
            val entry = m.entries.getValue(id)
            if (id.startsWith("tok:")) {
                require(entry.category == "voice" && samples.size <= original.size && samples.any { it != 0.toShort() })
            } else {
                require(entry.category == "cue" && samples.contentEquals(original))
            }
        }
        for ((id, samples) in parts) {
            if (id in root) continue
            require(m.entries.getValue(id).category == "phrase" && id.startsWith("phrase:") && id.length > 7)
            require(samples.any { it != 0.toShort() })
        }
        return ShortVoiceBank(parts, timbre = name, embedded = true)
    }

    // 两套同时有效才开放。目录缺失的普通构建（含原单包调试版）保留系统中文偏好。
    private val pair: Map<String, ShortVoiceBank>? by lazy {
        runCatching {
            val m = index("audio/male")
            val f = index("audio/female")
            if (m == null && f == null) return@lazy null
            val male = checked("male", requireNotNull(m))
            val female = checked("female", requireNotNull(f))
            require(male.clips.keys == female.clips.keys)
            require(male.clips.any { (id, pcm) ->
                id.startsWith("tok:") && !pcm.contentEquals(female.clips.getValue(id))
            })
            mapOf("male" to male, "female" to female)
        }.getOrElse { emptyMap() }
    }

    // 别名只引用实收且校验过的声音。普通根包没有明确音色时不能猜为男声或女声。
    private fun fingerprint(name: String): OnlineShortAudio? = runCatching {
        val bank = if (pair != null) pair?.get(name) ?: return null else {
            val m = requireNotNull(rootIndex)
            require(m.timbre == name && m.sampleRate == OfflineAudioMixer.DEFAULT_SAMPLE_RATE)
            ShortVoiceBank(decode("audio", m, true), timbre = name, embedded = true)
        }
        checkedShortAudio(bank, name)
    }.getOrNull()

    private val bundledMale by lazy { fingerprint("male") }
    private val bundledFemale by lazy { fingerprint("female") }

    fun bundled(timbre: String) = when (timbre) {
        "male" -> bundledMale
        "female" -> bundledFemale
        else -> null
    }

    val available: Boolean get() = pair?.size == 2
    private val fallback by lazy { ShortVoiceBank(baseline.clips, baseline.sampleRate, embedded = true) }

    fun select(timbre: String?): ShortVoiceBank {
        // 老断点没有选用音色，恢复时仍由原课与原有系统语音设置决定。
        if (timbre == null) return baseline
        val choices = pair ?: return baseline
        return choices[timbre] ?: fallback
    }
}

private object InstalledShortVoices {
    private var source: AssetManager? = null
    private lateinit var bank: ShortVoiceLibrary

    @Synchronized
    fun forAssets(assets: AssetManager): ShortVoiceLibrary {
        if (source !== assets) {
            bank = ShortVoiceLibrary { assets.open(it) }
            source = assets
        }
        return bank
    }
}

internal fun shortVoiceLibrary(context: Context) = InstalledShortVoices.forAssets(context.applicationContext.assets)

internal fun hasDualShortVoices(context: Context): Boolean = shortVoiceLibrary(context).available
