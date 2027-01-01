package com.yangxia.app.data

import com.yangxia.app.audio.ExplanationOutput
import com.yangxia.app.audio.RecordedExplanation
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.network.VoiceManifest
import com.yangxia.app.player.ExplainMath
import com.yangxia.app.player.TimelineEventDto
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.MobileIdentity
import com.yangxia.app.storage.CachedCourseEntity
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class VoiceCatalogMultiScriptTest {
    @get:Rule val temporary = TemporaryFolder()

    private val custom35Spec = VoiceScriptSpec(
        scriptId = "T023-r1",
        totalSeconds = 35,
        windows = listOf(
            VoiceScriptWindowSpec(0, 8, tab = 0, independent = true),
            VoiceScriptWindowSpec(8, 20, tab = 1, independent = true),
            VoiceScriptWindowSpec(20, 28, tab = 3, independent = true),
            VoiceScriptWindowSpec(28, 34, tab = 4, independent = true, isReminder = true),
        ),
        match = VoiceScriptMatchSpec(
            approvedProducts = mapOf("18-39岁-居家版" to "a18"),
            week = 1,
            day = "A",
            exercise = "split-squat",
            exerciseName = "原地分腿蹲",
            tempoStart = "down",
            tempoUp = 1.0,
            tempoDown = 2.0,
            cuesHash = "1".repeat(64),
            narrationHash = "2".repeat(64),
        ),
    )

    private fun buildWav(spec: VoiceScriptSpec): ByteArray {
        val b = ByteBuffer.allocate(spec.wavBytes).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(spec.wavBytes - 8).put("WAVEfmt ".toByteArray()).putInt(16)
            .putShort(1).putShort(1).putInt(44100).putInt(88200).putShort(2).putShort(16)
            .put("yxsg".toByteArray()).putInt(spec.tagBytes).put(spec.yxsgTag.toByteArray())
        if (spec.tagPad == 1) b.put(0)
        b.put("data".toByteArray()).putInt(spec.pcmBytes)
        for (w in spec.windows) {
            b.putShort(spec.pcmOffset + w.start * 88_200, 3200)
        }
        return b.array()
    }

    @Test fun bundledTimbreExtractionHandlesExplicitAndPrefixFormats() {
        assertEquals("female", VoiceScripts.extractTimbre(null, "female-voxcpm2-v1"))
        assertEquals("warm_female", VoiceScripts.extractTimbre(null, "warm_female-voxcpm2-v1"))
        assertEquals("male_coach", VoiceScripts.extractTimbre("male_coach", "female-voxcpm2-v1"))
        assertNull(VoiceScripts.extractTimbre(null, null))
        assertNull(VoiceScripts.extractTimbre("null", null))
        assertNull(VoiceScripts.extractTimbre(null, "null-v1"))
        assertFalse(VoiceScripts.isValidTimbre("null"))
        assertNull(VoiceScripts.extractTimbre("../bad", ""))
    }

    @Test fun non50SecondRegisteredScriptValidatesAudioPlaybackAndDynamicTicksWithoutOverflow() {
        VoiceScripts.registerForTest(custom35Spec).use {
            val wav = buildWav(custom35Spec)
            val digest = voiceHash(wav)
            assertTrue(isVoiceWav(wav, digest, "T023-r1"))
            assertFalse(isVoiceWav(wav, digest, "T022-r1"))

            // ExplainMath 动态刻度全部小于 35s，不会越界画布，且不含其他级别呼吸分栏
            val vStart = ExplainMath.voice("playing", 9.0, 35, paused = false, narrationOn = false, narrating = false, scriptId = "T023-r1")
            assertTrue(vStart.recorded)
            assertFalse(vStart.hasOtherLevels)
            assertTrue(ExplainMath.voice("playing", 2.0, 50, paused = false, narrationOn = false, narrating = false, scriptId = "T022-r1").hasOtherLevels)
            assertEquals(1, vStart.tab)
            assertEquals(listOf(8, 20, 28, 34), vStart.ticks)
            assertTrue(vStart.ticks.all { it in 1 until 35 })
            assertEquals("正在播放离线讲解", vStart.text)

            // 非 50s 稿本中途被撤回时保留 scriptId，不掉回 T022-r1 吞掉撤回提示
            val vRevoked = ExplainMath.voice("revoked", 12.0, 35, paused = false, narrationOn = false, narrating = false, scriptId = "T023-r1")
            assertEquals("录音已撤回，本段看文字", vRevoked.text)
            assertTrue(vRevoked.recorded)
            assertEquals(1, vRevoked.tab)
            assertEquals(listOf(8, 20, 28, 34), vRevoked.ticks)

            val vRem = ExplainMath.voice("playing", 28.5, 35, paused = false, narrationOn = false, narrating = false, scriptId = "T023-r1")
            assertEquals("正在播放结束提醒", vRem.text)
            assertTrue(vRem.isReminderOrLater)

            val vTail = ExplainMath.voice("playing", 34.2, 35, paused = false, narrationOn = false, narrating = false, scriptId = "T023-r1")
            assertEquals("讲解末尾留白", vTail.text)
            assertFalse(vTail.speaking)

            // RecordedExplanation 按 35s 规格恢复独立句与末秒留白完成判定
            val requests = mutableListOf<Int?>()
            var frames: Int? = 0
            val out = object : ExplanationOutput {
                override fun play(fromSecond: Int?, volume: Int): Boolean { requests.add(fromSecond); return true }
                override fun playedFrames(): Int? = frames
                override fun pause(): Boolean = true
                override fun stop() {}
                override fun close() {}
            }
            val ev = TimelineEventDto(time = 100.0, state = "explain", phaseGroup = "ex-1-explain", itemIndex = 1, narration = "分腿蹲")
            val track = RecordedExplanation("pin23", ev, out, custom35Spec) { true }
            track.restorePaused(100.0 + 21.0, 80)
            track.resume()
            assertEquals("waiting", track.state)
            track.tick(100.0 + 28.02)
            assertEquals(listOf(28), requests)
            assertEquals("playing", track.state)
            frames = 6 * RecordedExplanation.RATE
            track.tick(100.0 + 34.05)
            assertEquals("finished", track.state)
        }
    }

    @Test fun sameCourseMultiWindowCacheRequiresAllFilesReadyAndAccumulatesRevocations() {
        VoiceScripts.registerForTest(custom35Spec).use {
            val now = 1_800_000_000_000L
            var elapsed = 5_000L
            val login = AuthCredentials("https://test.invalid", "tok", "mobile_account", null, null,
                "u", MobileIdentity("st", "pr"), mapOf("p1" to "g1"), "sess1")
            val scope = checkNotNull(login.voiceScope("p1"))
            val row = CachedCourseEntity("rowA", "p1", "cA", "腿臀", 1, 1, "A", false, "snapA",
                "{}", null, "active", null, "t", batchId = "bA")
            val wav22 = buildWav(VoiceScripts.T022_R1)
            val wav23 = buildWav(custom35Spec)
            val clip0 = VoiceBinding(
                "rowA", "bA", "snapA", 0, "ex-0-explain",
                VoiceScripts.T022_R1.match.narrationHash, "rev0", voiceHash(wav22), "perm0", now + 120_000L,
                scriptId = "T022-r1", timbre = "female", wavBytes = VoiceScripts.T022_R1.wavBytes,
            )
            val clip1 = VoiceBinding(
                "rowA", "bA", "snapA", 1, "ex-1-explain",
                custom35Spec.match.narrationHash, "rev1", voiceHash(wav23), "perm1", now + 120_000L,
                scriptId = "T023-r1", timbre = "female", wavBytes = custom35Spec.wavBytes,
            )

            val cache = VoiceCache(temporary.root, 1, { elapsed }, { now + elapsed - 5_000L })
            val needed = cache.accept(scope, listOf(row), VoiceManifest(now, listOf(clip0, clip1), listOf("perm0", "perm1")), elapsed)
            assertEquals(2, needed.size)
            assertEquals(VoiceStatus.DOWNLOADING, cache.setting(scope)?.status)

            // 仅装完第 1 个文件时不能提前报 READY
            val st0 = cache.stage(scope, clip0, wav22)
            cache.install(scope, clip0, st0)
            assertEquals(VoiceStatus.DOWNLOADING, cache.setting(scope)?.status)

            // 第 2 个文件装完后整体才变为 READY
            val st1 = cache.stage(scope, clip1, wav23)
            cache.install(scope, clip1, st1)
            assertEquals(VoiceStatus.READY, cache.setting(scope)?.status)

            val leases = cache.candidates(scope, row)
            assertEquals(listOf(0, 1), leases.map { it.binding.itemIndex })
            val frozen0 = checkNotNull(cache.freeze(scope, leases[0], cache.readPcm(scope, leases[0])))
            val frozen1 = checkNotNull(cache.freeze(scope, leases[1], cache.readPcm(scope, leases[1])))
            assertEquals(VoiceScripts.T022_R1.pcmBytes, frozen0.pcm.size)
            assertEquals(custom35Spec.pcmBytes, frozen1.pcm.size)

            // 分两次先后撤回 perm0 与 perm1，revoked 集合累加不丢失前一次记录
            elapsed += 1_000
            cache.accept(scope, listOf(row), VoiceManifest(now + 1_000, listOf(clip1), listOf("perm1")), elapsed)
            assertTrue(cache.revoked(frozen0.pin))
            assertFalse(cache.revoked(frozen1.pin))

            elapsed += 1_000
            cache.accept(scope, listOf(row), VoiceManifest(now + 2_000, emptyList(), emptyList()), elapsed)
            assertTrue(cache.revoked(frozen0.pin))
            assertTrue(cache.revoked(frozen1.pin))
        }
    }
}
