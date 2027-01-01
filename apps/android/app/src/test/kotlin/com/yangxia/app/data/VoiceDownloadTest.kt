package com.yangxia.app.data

import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.network.VoiceManifest
import com.yangxia.app.network.needsVoiceServerUpdate
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.recordingHint
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.runTest
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 只验证已匹配的清单到本机副本的交接，不凭此证明原课命中或音轨能播放。 */
class VoiceDownloadTest {
    @get:Rule val temp = TemporaryFolder()
    private val scope = VoiceScope("sample", "1".repeat(64), "2".repeat(64))
    private val now = 1_800_000_000_000L
    private var elapsed = 0L
    private fun open() = VoiceCache(temp.root, 1, { elapsed }, { now + elapsed })
    private val cache by lazy { open() }
    private val row = CachedCourseEntity("row", scope.profileId, "course", "样例", 1, 1, "A", false,
        "snapshot", "{}", null, "active", null, "t", batchId = "batch")
    private val spec = VoiceScripts.T022_R1
    private fun wave(sample: Short): ByteArray {
        val b = ByteBuffer.allocate(spec.wavBytes).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(spec.wavBytes - 8).put("WAVEfmt ".toByteArray()).putInt(16)
            .putShort(1).putShort(1).putInt(44100).putInt(88200).putShort(2).putShort(16)
            .put("yxsg".toByteArray()).putInt(10).put("T022-r1/00data".toByteArray()).putInt(spec.pcmBytes)
        for (w in spec.windows) b.putShort(spec.pcmOffset + w.start * 88200, sample)
        return b.array()
    }

    private val aBytes = wave(3000)
    private val bBytes = wave(4000)
    private val a = VoiceBinding("row", "batch", "snapshot", 0, "ex-0-explain", spec.match.narrationHash,
        "revA", voiceHash(aBytes), "permA", now + 60_000, timbre = "a")
    private val b = a.copy(revision = "revB", permission = "permB", timbre = "b", digest = voiceHash(bBytes))
    private val next = b.copy(itemIndex = 1, phaseGroup = "ex-1-explain")
    private fun list(vararg clips: VoiceBinding, allowed: List<String> = clips.map { it.permission }) =
        VoiceManifest(now + elapsed, clips.toList(), allowed)
    private fun unavailable(): Nothing = throw ApiHttpException(404, "VOICE_UNAVAILABLE", "暂无")
    private fun playing(): PreparedVoice {
        cache.accept(scope, listOf(row), list(a), elapsed)
        cache.install(scope, a, cache.stage(scope, a, aBytes))
        val lease = checkNotNull(cache.candidate(scope, row, null))
        return checkNotNull(cache.freeze(scope, lease, cache.readPcm(scope, lease)))
    }

    private suspend fun sync(
        manifest: suspend () -> VoiceManifest,
        builtin: Boolean = false,
        fetch: suspend (VoiceBinding) -> ByteArray,
    ) {
        try {
            cache.downloadVoices(scope, Mutex(), { listOf(row) }, manifest, {}, { builtin }, fetch)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            cache.syncFailure(scope, e)
        }
    }

    @Test fun file404RechecksAndPreservesOnlyTheOriginalFrozenLease() = runTest {
        val track = playing()
        elapsed = 1000
        val c = b.copy(revision = "revC", permission = "permC", timbre = "c")
        var reads = 0
        val files = mutableListOf<String>()
        sync({
            if (++reads == 1) list(b, allowed = listOf("permA", "permB"))
            else list(c, allowed = listOf("permA", "permC"))
        }) { clip ->
            files.add(clip.revision)
            if (clip == b) unavailable()
            bBytes
        }
        assertEquals(2, reads)
        assertEquals(listOf("revB", "revC"), files)
        assertTrue(cache.allowed(track.pin))
        assertEquals(a, open().candidate(scope, row, track.pin)?.binding)
        assertEquals(c, cache.candidate(scope, row, null)?.binding)
        assertEquals(VoiceStatus.READY, cache.setting(scope)?.status)
        elapsed = 60_000
        assertFalse(cache.allowed(track.pin))
    }

    @Test fun oldTimbreSelectedAgainDoesNotExtendTheInProgressPin() = runTest {
        val track = playing()
        elapsed = 1000
        val newer = a.copy(until = now + 90_000)
        var reads = 0
        sync({
            if (++reads == 1) list(b, allowed = listOf("permA", "permB")) else list(newer)
        }) { unavailable() }
        assertEquals(2, reads)
        assertEquals(a, cache.candidate(scope, row, track.pin)?.binding)
        assertEquals(newer, cache.candidate(scope, row, null)?.binding)
        elapsed = 60_000
        assertFalse(cache.allowed(track.pin))
        assertNotNull(cache.candidate(scope, row, null))
    }

    @Test fun file404ThenRevocationStopsOldAudioAndDoesNotRetryRemovedFiles() = runTest {
        val track = playing()
        var reads = 0
        val files = mutableListOf<String>()
        sync({
            if (++reads == 1) list(b, allowed = listOf("permA", "permB")) else list()
        }) { files.add(it.revision); unavailable() }
        assertEquals(2, reads)
        assertEquals(listOf("revB"), files)
        assertFalse(cache.allowed(track.pin))
        assertTrue(cache.revoked(track.pin))
        assertNull(open().candidate(scope, row, track.pin))
        assertEquals(VoiceStatus.NO_MATCH, cache.setting(scope)?.status)
    }

    @Test fun unchangedFile404CannotLoopOrStarveTheNextWindow() = runTest {
        var reads = 0
        val files = mutableListOf<String>()
        sync({ list(a.copy(until = a.until + ++reads), next) }) {
            files.add(it.revision)
            if (it.itemIndex == 0) unavailable()
            bBytes
        }
        assertEquals(2, reads)
        assertEquals(listOf("revA", "revB"), files)
        assertPartial()
    }

    @Test fun brokenFirstFileDoesNotBlockTheSecondOrClaimFullReadiness() = runTest {
        for (kind in listOf("short", "hash", "interrupted", "temporary")) {
            cache.drop(scope)
            sync({ list(a, next) }) {
                if (it == next) bBytes else when (kind) {
                    "short" -> byteArrayOf(1)
                    "hash" -> bBytes
                    "interrupted" -> throw IOException()
                    else -> throw ApiHttpException(503, "TEMP", "稍后重试")
                }
            }
            assertPartial()
            sync({ list(a, next) }) { assertEquals(a, it); aBytes }
            assertEquals(VoiceStatus.READY, cache.setting(scope)?.status)
        }
    }

    private fun assertPartial() {
        val setting = checkNotNull(cache.setting(scope))
        assertEquals(VoiceStatus.PARTIAL, setting.status)
        val hint = recordingHint(setting, DevicePrefs(), null)
        assertTrue(hint.contains("部分录音") && hint.contains("刷新"))
        val leases = cache.candidates(scope, row)
        assertNull(cache.readPcm(scope, leases[0]))
        assertNotNull(cache.readPcm(scope, leases[1]))
    }

    @Test fun lateReadFailureCannotDeleteAFileInstalledDuringPlaybackPreparation() {
        cache.accept(scope, listOf(row), list(a), elapsed)
        val lease = checkNotNull(cache.candidate(scope, row, null))
        val missing = cache.readPcm(scope, lease)
        cache.install(scope, a, cache.stage(scope, a, aBytes))
        assertNull(cache.freeze(scope, lease, missing))
        assertNotNull(cache.readPcm(scope, lease))
        assertTrue(cache.checked(scope, a, cache.verifyStored(scope, a)))
        assertEquals(VoiceStatus.READY, cache.setting(scope)?.status)
    }

    @Test fun manifestRejectionAndLegacyServerNeverBorrowCachedAudio() = runTest {
        assertTrue(needsVoiceServerUpdate(null, 404, null))
        assertFalse(needsVoiceServerUpdate(null, 404, "2"))
        assertFalse(needsVoiceServerUpdate(a, 404, null))
        assertFalse(needsVoiceServerUpdate(null, 403, null))
        val track = playing()
        sync({ throw ApiHttpException(404, "VOICE_SERVER_UPDATE", "旧站点") }) { error("不应取件") }
        val status = checkNotNull(cache.setting(scope))
        assertEquals(VoiceStatus.SERVER_UPDATE, status.status)
        val hint = recordingHint(status, DevicePrefs(), null)
        assertTrue(hint.contains("服务端已更新") && hint.contains("刷新"))
        assertFalse(cache.allowed(track.pin))
        assertNull(open().candidate(scope, row, track.pin))
        val afterUpgrade = playing()
        sync({ unavailable() }) { error("不应取件") }
        assertFalse(cache.allowed(afterUpgrade.pin))
        assertNull(cache.setting(scope))
    }

    @Test fun interruptedRecheckOnlyKeepsUnaffectedUnexpiredPermissions() = runTest {
        val track = playing()
        var reads = 0
        sync({
            if (++reads == 1) list(b, allowed = listOf("permA", "permB")) else throw IOException()
        }) { unavailable() }
        assertEquals(2, reads)
        assertTrue(cache.allowed(track.pin))
        assertNull(cache.candidate(scope, row, null))
        assertEquals(VoiceStatus.RETRY, cache.setting(scope)?.status)
        assertEquals(a, open().candidate(scope, row, track.pin)?.binding)
        elapsed = 60_000
        assertFalse(cache.allowed(track.pin))
    }

    @Test fun forcedBuiltinVerifiesLaterCachedFileAndIssuesNoFileRequest() = runTest {
        playing()
        val cold = open()
        var requests = 0
        cold.downloadVoices(scope, Mutex(), { listOf(row) }, { list(next, a) }, {}, { true }) {
            requests++
            bBytes
        }
        assertEquals(0, requests)
        assertEquals(VoiceStatus.DEFERRED, cold.setting(scope)?.status)
        assertNull(cold.unchecked(scope))
    }
}
