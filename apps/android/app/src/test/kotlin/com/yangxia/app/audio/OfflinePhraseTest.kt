package com.yangxia.app.audio

import java.io.File
import java.util.zip.GZIPInputStream
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class OfflinePhraseTest {
    private val words = listOf("3", "2", "1", "开始")
    private val clips = words.mapIndexed { n, token ->
        "tok:$token" to shortArrayOf((n + 1).toShort())
    }.toMap()

    @Test fun missingFirstMiddleOrLastPieceCannotChangeACountdown() {
        for (key in clips.keys) {
            for (broken in listOf(clips - key, clips + (key to shortArrayOf()), clips + (key to ShortArray(8)))) {
                assertNull(OfflinePhrase.prepare(broken, words, 22050, 60, 50))
            }
        }
        assertNull(OfflinePhrase.prepare(clips, emptyList(), 22050, 60, 50))
        assertNull(OfflinePhrase.prepare(clips, listOf("1", "吸"), 22050, 60, 50))
        assertNull(OfflinePhrase.prepare(clips, listOf("1", "全部完成"), 22050, 60, 50))
    }

    @Test fun volumeIsNeverRaisedAndWholePhraseKeepsItsOrder() {
        assertNull(OfflinePhrase.prepare(clips, words, 22050, 60, 0))
        for (volume in listOf(1, 49, 50, 92, 100)) {
            val phrase = checkNotNull(OfflinePhrase.prepare(clips, words, 22050, 60, volume))
            assertEquals(volume / 100f, phrase.gain, 0f)
            assertArrayEquals(shortArrayOf(1, 2, 3, 4), phrase.pcm)
            assertEquals(22050, phrase.rate)
        }
    }

    @Test fun wholePhrasePrefersBundledWholeClipWithoutWeakeningTokenOrBudgetChecks() {
        val t10 = ShortArray(600) { 100 }
        val t5 = ShortArray(600) { 200 }
        val shortWhole = ShortArray(700) { 333 }
        val longWhole = ShortArray(1500) { 444 }
        val silentWhole = ShortArray(500) { 0 }
        val base = mapOf("tok:10_short" to t10, "tok:5" to t5)

        val picked = checkNotNull(OfflinePhrase.prepare(base + ("phrase:15" to shortWhole), listOf("10_short", "5"), 22050, 60, 80, "15"))
        assertArrayEquals(shortWhole, picked.pcm)
        assertEquals(0.8f, picked.gain, 0f)

        // 超出词元拼接时长或静音时回退词元拼接，不超原拍预算
        val spliced = checkNotNull(OfflinePhrase.prepare(base, listOf("10_short", "5"), 22050, 60, 80))
        assertArrayEquals(
            spliced.pcm,
            checkNotNull(OfflinePhrase.prepare(base + ("phrase:15" to longWhole), listOf("10_short", "5"), 22050, 60, 80, "15")).pcm,
        )
        assertArrayEquals(
            spliced.pcm,
            checkNotNull(OfflinePhrase.prepare(base + ("phrase:15" to silentWhole), listOf("10_short", "5"), 22050, 60, 80, "15")).pcm,
        )
        // 缺少必需词元时即使存在整词也拒绝，不放松原兜底校验
        assertNull(OfflinePhrase.prepare(mapOf("tok:10_short" to t10, "phrase:15" to shortWhole), listOf("10_short", "5"), 22050, 60, 80, "15"))
    }

    @Test fun activeVoicePackPassesIntegrityWholePhraseAndSeparatedTimingBudget() {
        val injected = System.getProperty("voicePackAssets")
        val dir = if (!injected.isNullOrBlank()) File(injected) else File("src/main/assets/audio")
        val manifest = Json.parseToJsonElement(dir.resolve("audio_manifest.json").readText()).jsonObject
        assertEquals(16, manifest.getValue("cueCount").jsonPrimitive.int)
        assertEquals(27, manifest.getValue("voiceCount").jsonPrimitive.int)
        val raw = GZIPInputStream(dir.resolve("audio_pcm.gz").inputStream()).use { it.readBytes() }
        val packed = manifest.getValue("entries").jsonObject.mapValues { (_, v) ->
            val e = v.jsonObject
            OfflineAudioMixer.decodeLittleEndianPcm16(
                raw,
                e.getValue("offsetSamples").jsonPrimitive.int,
                e.getValue("lengthSamples").jsonPrimitive.int,
            )
        }
        // 验证与默认 mobile-speech.ts 延时兼容的组末分开播报（不依赖改动核心库基线）
        for ((tokens, delay, window) in listOf(
            Triple(listOf("10"), 11074.0 / 22050, 1.95),
            Triple(listOf("10_short", "2"), 0.69, 1.95),
            Triple(listOf("10_short", "5"), 0.686, 1.95),
            Triple(listOf("10_short", "9"), 0.696, 1.95),
            Triple(listOf("2", "10_short", "4"), 0.984, 2.0),
        )) {
            assertNotNull(
                "组末分开播报应落在默认基线时窗内：$tokens",
                OfflinePhrase.separated(packed, tokens, listOf("本组完成"), 22050, 60, 60, 92, delay, window),
            )
        }
        // 10 是独立词元，不能只测 10_short 拼成的两位数。快拍时按实际采样率核分离。
        for (bpm in listOf(40, 60, 76, 88, 110)) {
            val rate = OfflineAudioMixer.playbackSampleRateForBpm(22050, bpm)
            val delay = 6664.0 / rate + 0.2
            val phrase = checkNotNull(OfflinePhrase.separated(packed, listOf("10"), listOf("本组完成"),
                22050, bpm, 92, 92, delay, 1.95, "10"))
            assertEquals(rate, phrase.rate)
            assertTrue(phrase.pcm.copyOfRange(0, 6664).any { it != 0.toShort() })
            assertTrue(phrase.pcm.copyOfRange(6664, (delay * rate).toInt()).all { it == 0.toShort() })
            assertTrue(phrase.pcm.takeLast(packed.getValue("tok:本组完成").size).any { it != 0.toShort() })
        }
        val phraseCount = manifest["phraseCount"]?.jsonPrimitive?.int ?: 0
        assertEquals(phraseCount, packed.keys.count { it.startsWith("phrase:") })
        if (phraseCount > 0) {
            val samples = listOf(
                "15" to listOf("10_short", "5"),
                "24" to listOf("2", "10_short", "4"),
                "70" to listOf("7", "10"),
                "100" to listOf("1", "百"),
                "10秒" to listOf("10", "秒"),
                "30秒" to listOf("3", "10", "秒"),
                "休息 60 秒" to listOf("休息", "6", "10", "秒"),
                "准备下一组" to listOf("准备", "下", "1", "组"),
                "准备下一项" to listOf("准备", "下一项"),
            )
            for ((text, tokens) in samples) {
                val whole = packed["phrase:$text"]
                val chosen = checkNotNull(OfflinePhrase.prepare(packed, tokens, 22050, 60, 92, text))
                val fallback = checkNotNull(OfflinePhrase.prepare(packed, tokens, 22050, 60, 92))
                assertArrayEquals("有整词时应命中，未附该整词仍按原拼接：$text", whole ?: fallback.pcm, chosen.pcm)
            }
            val sepWhole = checkNotNull(
                OfflinePhrase.separated(packed, listOf("10_short", "5"), listOf("本组完成"), 22050, 60, 92, 92, 0.686, 1.95, "15"),
            )
            val whole15 = packed["phrase:15"] ?: checkNotNull(
                OfflinePhrase.prepare(packed, listOf("10_short", "5"), 22050, 60, 92),
            ).pcm
            assertArrayEquals("组末「15 + 本组完成」首段应优先使用整词 phrase:15", whole15, sepWhole.pcm.copyOfRange(0, whole15.size))
        }
    }
}
