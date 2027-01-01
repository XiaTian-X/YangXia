package com.yangxia.app.data

import android.content.Context
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.Closeable
import java.util.concurrent.ConcurrentHashMap

internal data class VoiceScriptWindowSpec(
    val start: Int,
    val end: Int,
    val tab: Int,
    val independent: Boolean,
    val isOtherLevels: Boolean = false,
    val isReminder: Boolean = false,
)

internal data class VoiceScriptMatchSpec(
    val planFormat: String = "yangxia.plans/1",
    val templatesVersion: String = "v2026.12.13",
    val approvedProducts: Map<String, String>,
    val phase: String = "起始",
    val segmentType: String = "标准",
    val week: Int? = null,
    val day: String? = null,
    val blockKind: String = "sets",
    val exercise: String,
    val exerciseName: String,
    val mode: String = "reps",
    val perSide: Boolean = false,
    val alternate: Boolean = false,
    val tempoStart: String? = null,
    val tempoUp: Double? = null,
    val tempoDown: Double? = null,
    val tempoTop: Double? = null,
    val tempoBottom: Double? = null,
    val cuesHash: String,
    val narrationHash: String,
) {
    init {
        require((tempoStart != null) == (tempoUp != null && tempoDown != null)) {
            "tempoStart 与 tempoUp/tempoDown 须同时存在或同时为空"
        }
    }
}

internal data class VoiceScriptSpec(
    val scriptId: String,
    val totalSeconds: Int,
    val windows: List<VoiceScriptWindowSpec>,
    val match: VoiceScriptMatchSpec,
) {
    init {
        require(totalSeconds in 2..(Int.MAX_VALUE - 1024) / (SAMPLE_RATE * 2)) { "讲解时长无效" }
        require(windows.isNotEmpty() && windows.first().start == 0 && windows.first().end > 0) { "讲解首段无效" }
    }

    val yxsgTag: String = "$scriptId/00"
    val tagBytes: Int = yxsgTag.toByteArray(Charsets.US_ASCII).size
    val tagPad: Int = tagBytes % 2
    val dataHeaderOffset: Int = 44 + tagBytes + tagPad
    val pcmOffset: Int = dataHeaderOffset + 8
    val pcmBytes: Int = totalSeconds * SAMPLE_RATE * 2
    val wavBytes: Int = pcmOffset + pcmBytes
    val cuts: List<Int> = listOf(0) + windows.map { it.end }
    val tailStart: Int = cuts.last()
    val reminderStart: Int = windows.firstOrNull { it.isReminder }?.start ?: tailStart
    val independentSentences: IntArray = windows.filter { it.start > 0 && it.independent }.map { it.start }.toIntArray()
    val tickMarks: List<Int> = (windows.map { it.start }.filter { it > 0 } + tailStart).distinct().filter { it in 1 until totalSeconds }

    init {
        for (i in 1 until windows.size) {
            require(windows[i].start == windows[i - 1].end && windows[i].end > windows[i].start) { "$scriptId 分段不连续" }
        }
        require(tailStart < totalSeconds) { "$scriptId 末尾须保留至少 1 秒静音" }
    }

    companion object {
        const val SAMPLE_RATE = 44_100
    }
}

internal object VoiceScripts {
    const val DEFAULT_SCRIPT_ID = "T022-r1"
    private val TIMBRE_RE = Regex("^[a-z0-9][a-z0-9_-]{0,31}$")

    val T022_R1 = VoiceScriptSpec(
        scriptId = DEFAULT_SCRIPT_ID,
        totalSeconds = 50,
        windows = listOf(
            VoiceScriptWindowSpec(0, 6, tab = 0, independent = true),
            VoiceScriptWindowSpec(6, 18, tab = 0, independent = false, isOtherLevels = true),
            VoiceScriptWindowSpec(18, 30, tab = 1, independent = true),
            VoiceScriptWindowSpec(30, 35, tab = 2, independent = true),
            VoiceScriptWindowSpec(35, 40, tab = 3, independent = true),
            VoiceScriptWindowSpec(40, 43, tab = 4, independent = true),
            VoiceScriptWindowSpec(43, 49, tab = 4, independent = true, isReminder = true),
        ),
        match = VoiceScriptMatchSpec(
            approvedProducts = mapOf(
                "18-39岁-居家版" to "a18",
                "18-39岁-纯徒手版" to "a18",
                "40-64岁-居家版" to "a40",
                "40-64岁-纯徒手版" to "a40",
            ),
            week = 1,
            day = "A",
            exercise = "squat",
            exerciseName = "徒手深蹲",
            tempoStart = "down",
            tempoUp = 1.0,
            tempoDown = 2.0,
            cuesHash = "fd0f354e5d0c0ecc61274100ed0d1cc2930333e4f19419bb3af742a61b261d4a",
            narrationHash = "de39d9bff0248704437dda46ebca90ef931ba8a6b6bfc37afa2719990d9da5a6",
        ),
    )

    private val builtins = mapOf(T022_R1.scriptId to T022_R1)
    private val testExtras = ConcurrentHashMap<String, VoiceScriptSpec>()

    fun byId(scriptId: String): VoiceScriptSpec? = builtins[scriptId] ?: testExtras[scriptId]

    fun all(): List<VoiceScriptSpec> = builtins.values + testExtras.values

    /** 仅供单元测试注入多稿本/非 50 秒规格，禁止覆盖内置受控稿本。 */
    fun registerForTest(spec: VoiceScriptSpec): Closeable {
        require(!builtins.containsKey(spec.scriptId)) { "禁止覆盖内置受控稿本：${spec.scriptId}" }
        testExtras[spec.scriptId] = spec
        return Closeable { testExtras.remove(spec.scriptId) }
    }

    fun isValidTimbre(value: String?): Boolean =
        !value.isNullOrBlank() && value != "null" && TIMBRE_RE.matches(value)

    fun extractTimbre(explicitTimbre: String?, voicePack: String?): String? {
        // 新包显式 timbre 为完整标识，含短横线也不截断。损坏时不能退到另一音色。
        if (explicitTimbre != null) return explicitTimbre.takeIf(::isValidTimbre)
        val prefix = voicePack?.substringBefore('-')?.lowercase()
        return prefix?.takeIf(::isValidTimbre)
    }

    @Volatile private var cachedBundledTimbreLoaded = false
    @Volatile private var cachedBundledTimbre: String? = null

    fun clearBundledTimbreCacheForTest() {
        cachedBundledTimbreLoaded = false
        cachedBundledTimbre = null
    }

    fun bundledTimbre(context: Context): String? {
        if (cachedBundledTimbreLoaded) return cachedBundledTimbre
        val resolved = runCatching {
            val raw = context.assets.open("audio/audio_manifest.json").bufferedReader().use { it.readText() }
            val obj = Json.parseToJsonElement(raw).jsonObject
            val explicit = obj["timbre"]?.jsonPrimitive
            if (explicit != null && !explicit.isString) return@runCatching null
            extractTimbre(explicit?.contentOrNull, obj["voicePack"]?.jsonPrimitive?.takeIf { it.isString }?.contentOrNull)
        }.getOrNull()
        cachedBundledTimbre = resolved
        cachedBundledTimbreLoaded = true
        return resolved
    }
}
