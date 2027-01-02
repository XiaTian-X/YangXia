package com.yangxia.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.ShortVoiceBank
import com.yangxia.app.audio.checkedShortAudio
import com.yangxia.app.audio.shortVoiceLibrary
import com.yangxia.app.audio.verifyOnlineShort
import com.yangxia.app.data.OnlineShortAction
import com.yangxia.app.data.OnlineShortCache
import com.yangxia.app.data.VoiceScope
import com.yangxia.app.data.voiceHash
import com.yangxia.app.network.OnlineShortBinding
import com.yangxia.app.network.OnlineShortManifest
import com.yangxia.app.storage.CachedCourseEntity
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.util.zip.GZIPOutputStream
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 实际解码、临时写入、离线重读与撤回。只用 APK 的提示音和合成测试信号，不读取个人音库或发出声音。 */
@RunWith(AndroidJUnit4::class)
class OnlineShortCacheDeviceTest {
    @Test fun fullPackRoundTripAndRevocation() {
        val ctx = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue("只在隔离包验证", ctx.packageName != "com.yangxia.app")
        val clips = shortVoiceLibrary(ctx).baseline.clips.mapValues { (id, samples) ->
            if (id.startsWith("tok:")) ShortArray(1000) { if (it % 2 == 0) 250 else -250 } else samples
        }
        val expected = checkedShortAudio(ShortVoiceBank(clips, timbre = "female", embedded = true), "female")
        val total = clips.values.sumOf { it.size }
        val buffer = ByteBuffer.allocate(2 * total).order(ByteOrder.LITTLE_ENDIAN)
        val manifest = buildJsonObject {
            put("schema", "yangxia.android-audio/1")
            put("sampleRate", 22050)
            put("bitDepth", 16)
            put("channels", 1)
            put("timbre", "female")
            put("cueCount", 16)
            put("voiceCount", 27)
            put("totalSamples", total)
            putJsonObject("entries") {
                for ((id, pcm) in clips) putJsonObject(id) {
                    put("offsetSamples", buffer.position() / 2)
                    put("lengthSamples", pcm.size)
                    put("category", if (id.startsWith("tok:")) "voice" else "cue")
                    for (sample in pcm) buffer.putShort(sample)
                }
            }
            put("pcmSha256", voiceHash(buffer.array()))
        }.toString().toByteArray()
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { it.write(buffer.array()) }
        val zip = out.toByteArray()
        val frame = ByteBuffer.allocate(manifest.size + zip.size + 4).putInt(manifest.size).put(manifest).put(zip).array()
        val now = System.currentTimeMillis()
        val dir = Files.createTempDirectory(ctx.cacheDir.toPath(), "test-short-").toFile()
        try {
            fun store() = OnlineShortCache(dir, 1, { 0L }, { now }, { null }) { m, z, tone ->
                verifyOnlineShort(ctx, m, z, tone)
            }
            val key = VoiceScope("test", "f".repeat(64), "test")
            val row = CachedCourseEntity("r", "test", "c", "合成课", 1, 1, "A", false, "snap",
                "{}", null, "active", null, "t", batchId = "sample")
            val clip = OnlineShortBinding(
                "r", "sample", "snap", "allow", now + 60_000, "series", "rev", 2L, "female",
                expected.contentId, expected.compatId, voiceHash(manifest), voiceHash(zip), voiceHash(buffer.array()),
                manifest.size, zip.size, "synthetic",
            )
            val previous = clip.copy(revision = "prior", releaseSeq = 1L, permission = "prior-permission",
                contentId = "a".repeat(64))
            val both = listOf(previous.permission, clip.permission)
            val cache = store()
            cache.accept(key, listOf(row), OnlineShortManifest(now, both, listOf(previous, clip)), 0)
            val choice = checkNotNull(cache.setting(key, null)).choices.single { it.latest }
            val lease = checkNotNull(cache.candidate(key, choice))
            cache.install(key, lease, cache.stage(key, clip, frame))
            val preview = checkNotNull(cache.preview(key, lease))
            assertEquals(expected.contentId, preview.audio.contentId)
            assertNull(cache.resolve(key, "r", "snap", "female", null, false))
            cache.change(key, lease, OnlineShortAction.USE)
            val playing = checkNotNull(cache.resolve(key, "r", "snap", "female", null, false))
            val cold = store()
            val resumed = checkNotNull(cold.resolve(key, "r", "snap", "female", playing.pin, true))
            assertArrayEquals(clips.getValue("tok:吸"), resumed.audio.bank.clips.getValue("tok:吸"))
            assertTrue(resumed.allowed())
            // 旧版仍在、较新版停止新用。只有已经开始的那节课带原引用才可继续。
            cold.accept(key, listOf(row), OnlineShortManifest(now, both, listOf(previous)), 0)
            assertTrue(resumed.allowed())
            assertNull(cold.candidate(key, choice))
            assertNull(cold.resolve(key, "r", "snap", "female", null, false))
            assertEquals(playing.pin, store().resolve(key, "r", "snap", "female", playing.pin, true)?.pin)
            cold.accept(key, listOf(row), OnlineShortManifest(now, emptyList(), emptyList()), 0)
            assertFalse(resumed.allowed())
            assertNull(store().resolve(key, "r", "snap", "female", playing.pin, true))
            assertFalse(dir.walk().any { it.extension == "pack" || it.extension == "part" })
        } finally {
            dir.deleteRecursively()
        }
    }
}
