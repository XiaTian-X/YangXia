package com.yangxia.app.audio

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.*
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.security.MessageDigest
import java.util.zip.GZIPOutputStream

/** 仅用内存合成样点。两个音色的片段排列相反，靠偏移或序号选词会拿到错误的声音。 */
class DualShortVoicesTest {
    private val cues = (1..16).map { "cue_$it" }
    private val words = ((0..10).map { it.toString() } + listOf(
        "10_short", "百", "呼", "吸", "深吸气", "慢呼气", "下一项", "组", "秒", "下", "开始",
        "最后三次", "本组完成", "全部完成", "休息", "准备",
    )).map { "tok:$it" }
    private val phrases = ((11..30).toList() + listOf(35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 120, 150, 180))
        .map { "phrase:$it" } + listOf("phrase:准备下一项", "phrase:准备下一组") +
        listOf(5, 10, 15, 20, 30, 45, 60, 90).map { "phrase:${it}秒" } +
        listOf(15, 30, 45, 60, 90, 120).map { "phrase:休息 $it 秒" }

    private fun pack(
        name: String? = null, voice: Int = 1, compressed: Boolean = false,
        cue: Int = 9, silence: String? = null, wordFrames: Int = 600,
    ): Map<String, ByteArray> {
        val dir = if (name == null) "audio" else "audio/$name"
        val voiceIds = words + if (name == null) emptyList() else phrases
        val audio = ByteArrayOutputStream()
        val entries = buildJsonObject {
            for (id in cues + if (name == "female") voiceIds.reversed() else voiceIds) {
                val size = if (id in words) wordFrames else 500
                put(id, buildJsonObject {
                    put("category", when (id) { in words -> "voice"; in cues -> "cue"; else -> "phrase" })
                    put("offsetSamples", audio.size() / 2)
                    put("lengthSamples", size)
                })
                val sample = when (id) { silence -> 0; in cues -> cue; else -> voice * 100 + voiceIds.indexOf(id) }
                repeat(size) {
                    audio.write(sample and 255)
                    audio.write(sample shr 8)
                }
            }
        }
        val bytes = audio.toByteArray()
        val manifest = buildJsonObject {
            put("schema", "yangxia.android-audio/1")
            put("sampleRate", 22050)
            put("channels", 1)
            put("bitDepth", 16)
            put("totalSamples", bytes.size / 2)
            put("pcmSha256", MessageDigest.getInstance("SHA-256").digest(bytes).toHexString())
            put("cueCount", 16)
            put("voiceCount", 27)
            if (name != null) {
                put("phraseCount", phrases.size)
                put("timbre", name)
            }
            put("entries", entries)
        }
        val content = if (compressed) ByteArrayOutputStream().also {
            GZIPOutputStream(it).use { stream -> stream.write(bytes) }
        }.toByteArray() else bytes
        return mapOf(
            "$dir/audio_manifest.json" to manifest.toString().toByteArray(),
            "$dir/audio_pcm" + (if (compressed) ".gz" else "") to content,
        )
    }

    private val root = pack()
    private val female = pack("female", 2, compressed = true)
    private val male = pack("male", 3)
    private fun library(files: Map<String, ByteArray>) = ShortVoiceLibrary {
        files[it]?.inputStream() ?: throw FileNotFoundException(it)
    }

    @Test fun choosesEachVoiceByIdAndCachesBothEvenWhenTheOtherEngineChangesVoice() {
        val files = root + male + female
        val reads = mutableListOf<String>()
        val lib = ShortVoiceLibrary {
            reads.add(it)
            files[it]?.inputStream() ?: throw FileNotFoundException(it)
        }
        assertTrue(lib.available)
        val before = reads.size
        val f = lib.select("female")
        val m = lib.select("male")
        assertSame(f, lib.select("female"))
        assertSame(m, lib.select("male"))
        assertEquals(before, reads.size)
        assertEquals("female", f.timbre)
        assertEquals("male", m.timbre)
        assertEquals(92, m.clips.size)
        for ((id, voice) in (words + phrases).withIndex()) {
            assertEquals(200 + id, f.clips.getValue(voice).first().toInt())
            assertEquals(300 + id, m.clips.getValue(voice).first().toInt())
        }
        for (bank in listOf(f, m)) {
            for (id in cues) assertArrayEquals(lib.baseline.clips[id], bank.clips[id])
            assertTrue(bank.useOffline(false, true, false))
            assertTrue(bank.useOffline(false, false, false))
        }
        assertNull(lib.select("other").timbre)
        assertSame(lib.baseline.clips, lib.select("other").clips)
        assertTrue(lib.select("other").useOffline(false, true, false))
    }

    @Test fun legacyResumeWithNoChoiceKeepsTheRootAndOriginalSystemVoicePolicy() {
        for (assets in listOf(root + female + male, root + female, root)) {
            val lib = library(assets)
            lib.select("female")
            val resumed = lib.select(null)
            assertSame(lib.baseline, resumed)
            assertNull(resumed.timbre)
            assertEquals(43, resumed.clips.size)
            assertFalse(resumed.useOffline(false, true, false))
            assertTrue(resumed.useOffline(true, true, false))
            assertTrue(resumed.useOffline(false, false, false))
        }
    }

    @Test fun ordinaryBuildsAndPreviousSingleVoiceBuildsKeepTheirOwnPreferences() {
        val oldSingle = female.mapKeys { it.key.replace("audio/female/", "audio/") }
        for (assets in listOf(root, oldSingle)) {
            val lib = library(assets)
            assertFalse(lib.available)
            val choice = lib.select("male")
            assertSame(lib.baseline, choice)
            assertEquals(if (assets === root) 43 else 92, choice.clips.size)
            assertFalse(choice.useOffline(false, true, false))
            assertTrue(choice.useOffline(true, true, false))
            assertTrue(choice.useOffline(false, true, true))
            assertTrue(choice.useOffline(false, false, false))
        }
    }

    @Test fun missingBrokenOrMislabeledSideCannotBecomeASingleVoiceOrCrossPlay() {
        val json = "audio/male/audio_manifest.json"
        val raw = "audio/male/audio_pcm"
        val pcm = male.getValue(raw)
        fun change(old: String, new: String): Map<String, ByteArray> {
            val text = male.getValue(json).decodeToString()
            require(old in text)
            return male + (json to text.replace(old, new).toByteArray())
        }
        val broken = listOf(
            emptyMap(), male - raw, male + (raw to pcm.copyOf(pcm.size - 1)), male + (raw to pcm.plus(0.toByte())),
            male + (raw to pcm.clone().also { it[22_000] = 0 }), male + (json to byteArrayOf(0)),
            change("\"male\"", "\"female\""), change("22050", "44100"), change("\"phraseCount\":49", "\"phraseCount\":48"),
            change("\"offsetSamples\":500,", "\"offsetSamples\":501,"), change("tok:吸", "tok:吸气"),
            change("phrase:27", "phrase:777"), change("\"category\":\"voice\"", "\"category\":\"phrase\""),
            pack("male", 2), pack("male", 3, cue = 8), pack("male", 3, silence = "tok:呼"),
            pack("male", 3, silence = "phrase:27"), pack("male", 3, wordFrames = 601),
        )
        for ((i, variant) in broken.withIndex()) {
            val lib = library(root + female + variant)
            assertFalse("异常样例 $i", lib.available)
            for (key in listOf("male", "female")) {
                val choice = lib.select(key)
                assertNull(choice.timbre)
                assertSame(lib.baseline.clips, choice.clips)
                assertTrue(choice.useOffline(false, true, false))
            }
        }
        val gz = "audio/female/audio_pcm.gz"
        assertFalse(library(root + male + female + (gz to female.getValue(gz).copyOf(40))).available)
        assertFalse(library(male + female).available)
    }

    @Test fun wholePhraseSplicedCountdownAndSeparatedEndingUseTheSameSelectedBank() {
        val lib = library(root + female + male)
        for (key in listOf("female", "male")) {
            val bank = lib.select(key).clips
            val words = listOf("2", "10_short", "7")
            val full = checkNotNull(OfflinePhrase.prepare(bank, words, 22050, 60, 75, "27"))
            assertArrayEquals(bank["phrase:27"], full.pcm)
            val countdown = listOf("3", "2", "1", "开始")
            val preview = checkNotNull(OfflinePhrase.prepare(bank, countdown, 22050, 60, 100))
            assertArrayEquals(OfflineAudioMixer.crossfadeConcat(countdown.map { bank.getValue("tok:$it") }), preview.pcm)
            assertNull(OfflinePhrase.prepare(bank, countdown, 22050, 60, 0))
            val closing = checkNotNull(OfflinePhrase.separated(bank, words, listOf("本组完成"), 22050, 60,
                75, 100, 0.5, 1.0, "27"))
            assertEquals((full.pcm.first() * 0.75).toInt(), closing.pcm.first().toInt())
            assertEquals(0, closing.pcm[9000].toInt())
            assertEquals(bank.getValue("tok:本组完成").last(), closing.pcm.last())
        }
    }
}
