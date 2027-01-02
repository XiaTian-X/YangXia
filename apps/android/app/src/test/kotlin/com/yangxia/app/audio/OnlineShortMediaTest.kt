package com.yangxia.app.audio

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

/** 对照物只用原公开合成基线，和 scripts/test/voice-pack-media.test.ts 共用相同输入。 */
class OnlineShortMediaTest {
    private val dir = File("src/main/assets/audio")
    private val root = Json.parseToJsonElement(dir.resolve("audio_manifest.json").readText()).jsonObject
    private val manifest = JsonObject(root + ("timbre" to JsonPrimitive("male")))
    private val compressed = dir.resolve("audio_pcm.gz").readBytes()
    private val raw by lazy { GZIPInputStream(compressed.inputStream()).use { it.readBytes() } }

    private fun compress(data: ByteArray): ByteArray = ByteArrayOutputStream().also {
        GZIPOutputStream(it).use { stream -> stream.write(data) }
    }.toByteArray()

    private fun parse(text: String = manifest.toString(), gz: ByteArray = compressed, name: String = "male") =
        decodeOnlineShort(text.toByteArray(), gz, name)

    private fun fails(block: () -> Unit) {
        assertThrows(Exception::class.java) { block() }
    }

    @Test fun sameVoiceAcrossContainerChangesAndDifferentPhysicalOrder() {
        val bank = parse()
        assertEquals("033f84fe912f70b165de11e6a78fa5b5001f0423aea5b7770b4b1caf5e3847e6", bank.contentId)
        assertEquals(SHORT_COMPAT_ID, bank.compatId)
        assertTrue(bank.bank.embedded)
        val target = ByteArrayOutputStream()
        val moved = buildJsonObject {
            for ((id, value) in manifest.getValue("entries").jsonObject.entries.toList().reversed()) {
                val e = value.jsonObject
                put(id, JsonObject(e + ("offsetSamples" to JsonPrimitive(target.size() / 2))))
                target.write(raw, 2 * e.getValue("offsetSamples").jsonPrimitive.int, 2 * e.getValue("lengthSamples").jsonPrimitive.int)
            }
        }
        val pcm = target.toByteArray()
        val index = JsonObject(manifest + ("entries" to moved) +
            ("pcmSha256" to JsonPrimitive(MessageDigest.getInstance("SHA-256").digest(pcm).toHexString())))
        val reordered = parse(index.toString(), compress(pcm))
        assertEquals(bank.contentId, reordered.contentId)
        for ((id, clip) in bank.bank.clips) assertArrayEquals(clip, reordered.bank.clips[id])
    }

    @Test fun exactWebAndServerDigestForAll49Sentences() {
        val clips = parse().bank.clips.toMutableMap()
        val numbers = (11..30) + listOf(35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 120, 150, 180)
        val ids = numbers.map { it.toString() } + listOf("准备下一项", "准备下一组") +
            listOf(5, 10, 15, 20, 30, 45, 60, 90).map { "${it}秒" } +
            listOf(15, 30, 45, 60, 90, 120).map { "休息 $it 秒" }
        for (id in ids) clips["phrase:$id"] = ShortArray(500) { 500 }
        val full = checkedShortAudio(ShortVoiceBank(clips, timbre = "male", embedded = true), "male")
        assertEquals("bb7e8eecfacfce60ba92d01458cd9033fda7c5ba07e445cf42305136729caa28", full.contentId)
        assertEquals(92, full.bank.clips.size)
    }

    @Test fun changingTheIdToSampleMappingIsNotARepack() {
        val original = parse()
        val changed = manifest.toString().replace("tok:吸", "swap").replace("tok:呼", "tok:吸").replace("swap", "tok:呼")
        // 原词元帧上限不同，交换后的超限项应被拒绝，不能只核对扁平 PCM。
        fails { parse(changed) }
        val clips = original.bank.clips.toMutableMap()
        clips["tok:3"] = clips.getValue("tok:3").copyOf().also { it[147] = (it[147] + 1).toShort() }
        val revised = checkedShortAudio(ShortVoiceBank(clips), "male")
        assertNotEquals(original.contentId, revised.contentId)
        assertEquals(original.compatId, revised.compatId)
        clips["cue_hold"] = clips.getValue("cue_hold").copyOf().also { it[2] = (it[2] + 1).toShort() }
        fails { checkedShortAudio(ShortVoiceBank(clips), "male") }
    }

    @Test fun rejectsWrongIdentityMissingTermsCorruptBytesDuplicateKeysAndInvalidLayouts() {
        val text = manifest.toString()
        fails { parse(name = "female") }
        fails { parse(root.toString()) }
        fails { parse(gz = compressed.copyOf(125)) }
        fails { parse(gz = compress(raw + 0.toByte())) }
        fails { parse(gz = compress(raw.copyOf().also { it[1] = (it[1] + 1).toByte() })) }
        for (bad in listOf(
            text.replace("tok:10_short", "tok:01"),
            text.replace("22050", "48000"), text.replace("bitDepth", "bitsPerSample"),
            text.replace("\"offsetSamples\":0,", "\"offsetSamples\":1,"),
            "{\"timbre\":\"male\"," + text.drop(1),
            "{\"tim\\u0062re\":\"male\"," + text.drop(1),
            text.replace("\"voiceCount\":27", "\"voiceCount\":\"27\""),
            text.replace("\"voiceCount\":27", "\"voiceCount\":null"),
        )) {
            assertNotEquals(text, bad)
            fails { parse(bad) }
        }
    }

    @Test fun signalWindowAndSpliceBudgetAreInclusiveButDoNotPermitOneFrameOver() {
        val clips = parse().bank.clips.toMutableMap()
        fun check() = checkedShortAudio(ShortVoiceBank(clips), "female")
        clips["tok:3"] = ShortArray(2646) { if (it >= 2205) 500 else 0 }
        check()
        clips["tok:3"] = ShortArray(2647) { if (it >= 2206) 500 else 0 }
        fails { check() }
        clips["tok:3"] = ShortArray(440) { 500 }
        fails { check() }
        clips["tok:3"] = ShortArray(441) { 500 }
        clips["tok:10_short"] = ShortArray(600) { 400 }
        clips["phrase:13"] = ShortArray(600 + 441 - 220) { 500 }
        check()
        clips["phrase:13"] = clips.getValue("phrase:13") + 1.toShort()
        fails { check() }
        clips.remove("phrase:13")
        clips["phrase:1，吸"] = ShortArray(500) { 500 }
        fails { check() }
    }

    @Test fun delayedSpeakerCannotRunPastTheNextCue() {
        val p = OfflinePhrase(ShortArray(900), 1000, 1f)
        assertNull(p.latestShortStart(0.899))
        assertEquals(0L, p.latestShortStart(0.9))
        assertEquals(150L, p.latestShortStart(1.2))
        assertNull(p.latestShortStart(Double.NaN))
    }
}
