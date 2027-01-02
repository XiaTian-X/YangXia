package com.yangxia.app.data

import com.yangxia.app.network.VOICE_WAV_BYTES
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.network.VoiceManifest
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.MobileIdentity
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.recordingHint
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class VoiceCacheTest {
    @get:Rule val temporary = TemporaryFolder()
    private val now = 1_800_000_000_000L
    private var elapsed = 4_000L
    private var wallOffset = 0L
    private val login = AuthCredentials("https://test.invalid", "token", "mobile_account", null, null,
        "sample", MobileIdentity("station", "principal"), mapOf("user" to "grant"), "session")
    private val key = checkNotNull(login.voiceScope("user"))
    private val row = CachedCourseEntity("row", "user", "course", "示例", 1, 1, "A", false, "snapshot",
        "{}", null, "active", null, "t", batchId = "batch")
    private val clip = VoiceBinding("row", "batch", "snapshot", 0, "ex-0-explain",
        "de39d9bff0248704437dda46ebca90ef931ba8a6b6bfc37afa2719990d9da5a6", "revision",
        "a".repeat(64), "permission", now + 60_000L)
    private fun store(boot: Int = 1) = VoiceCache(temporary.root, boot, { elapsed }, { now + elapsed - 4_000L + wallOffset })
    private fun VoiceCache.sync(voice: VoiceBinding? = clip, allowed: List<String> = listOf(clip.permission)) =
        accept(key, listOf(row), VoiceManifest(now + elapsed - 4_000L, listOfNotNull(voice), allowed), elapsed)

    @Test fun aNameAloneOrAnotherRevisionCannotClaimAPair() {
        val content = "b".repeat(64)
        val compat = "c".repeat(64)
        val same = clip.copy(timbre = "male", requestedTimbre = "male")
        assertFalse(same.sameVoice("male", content, compat, "short"))
        val paired = same.copy(pairingId = "pair", shortRevision = "short", shortContentId = content, shortCompatId = compat)
        assertTrue(paired.sameVoice("male", content, compat, "short"))
        assertFalse(paired.sameVoice("male", content, compat, "other"))
        assertFalse(paired.sameVoice("male", content, null, "short"))
        assertFalse(paired.sameVoice("female", content, compat, "short"))
        assertFalse(paired.sameVoice("male", compat, compat, "short"))
    }

    @Test fun authorizationToListenDoesNotEstablishPairing() {
        val cache = store()
        val paired = clip.copy(requestedTimbre = "male", pairingId = "pair", shortRevision = "short",
            shortContentId = "b".repeat(64), shortCompatId = "c".repeat(64))
        val current = VoiceManifest(now, listOf(paired), listOf(clip.permission), true, listOf("pair"))
        cache.accept(key, listOf(row), current, elapsed)
        assertEquals(paired, cache.candidate(key, row, null)?.binding)
        cache.accept(key, listOf(row), current.copy(allowedPairings = emptyList()), elapsed)
        assertNull(cache.candidate(key, row, null))
        cache.sync()
        assertEquals(clip, cache.candidate(key, row, null)?.binding)
    }

    @Test fun unpairingStopsOnlyStrictPlaybackAndRefreshDoesNotExtendTheOriginalPin() {
        val paired = clip.copy(requestedTimbre = "male", pairingId = "pair", shortRevision = "short",
            shortContentId = "b".repeat(64), shortCompatId = "c".repeat(64))
        for (strict in listOf(false, true)) {
            val cache = store()
            val current = VoiceManifest(now, listOf(paired), listOf(clip.permission), true, listOf("pair"))
            cache.accept(key, listOf(row), current, elapsed)
            val pin = checkNotNull(cache.freeze(key, checkNotNull(cache.candidate(key, row, null)), ByteArray(1), strict)).pin
            cache.accept(key, listOf(row), current.copy(voices = listOf(paired.copy(until = clip.until + 60000))), elapsed)
            assertEquals(clip.until, cache.candidate(key, row, pin)?.binding?.until)
            cache.sync()
            assertEquals(!strict, cache.allowed(pin))
            assertFalse(cache.revoked(pin))
            assertNull(cache.candidate(key, row, pin)?.binding?.pairingId)
            cache.drop(key)
        }
    }

    @Test fun loginAndBoundSessionsDoNotShareALeaseOrRetrofitLegacyIdentity() {
        assertNull(login.copy(sessionId = null).voiceScope("user"))
        assertNull(login.voiceScope("unknown"))
        assertNotEquals(key, login.copy(sessionId = "another").voiceScope("user"))
        assertNotEquals(key, login.copy(grants = mapOf("user" to "next")).voiceScope("user"))
        assertNotEquals(key, login.copy(identity = MobileIdentity("another", "principal")).voiceScope("user"))
        val bound = login.copy(sessionKind = "mobile_bound", boundProfileId = "user", username = null,
            identity = MobileIdentity("station", "user"))
        assertNotEquals(key, bound.voiceScope("user"))
        assertNotEquals(bound.voiceScope("user"), bound.copy(sessionId = "scan2").voiceScope("user"))
        assertNotEquals(key, login.copy(serverUrl = "https://alias.invalid").voiceScope("user"))
    }

    @Test fun validClockAndLiveCourseRequiredEvenAfterProcessRestart() {
        val cache = store()
        cache.sync()
        fun fresh() = cache.candidate(key, row, null)
        assertNotNull(fresh())
        for (other in listOf(row.copy(snapshotHash = "next"), row.copy(courseRecordId = "old"),
            row.copy(batchId = "other"), row.copy(half = true), row.copy(profileId = "other"),
            row.copy(status = "invalidated"), row.copy(parts = 2), row.copy(variant = "other")))
            assertNull(cache.candidate(key, other, null))
        assertNotNull(store().candidate(key, row, null))
        assertNull(store(2).candidate(key, row, null))
        assertNull(store(-1).candidate(key, row, null))
        wallOffset = -301_000L
        assertNull(fresh())
        wallOffset = 0L
        elapsed = 3_999L
        assertNull(fresh())
        elapsed = 63_999L
        assertNotNull(fresh())
        elapsed++
        assertNull(fresh())
        assertEquals(VoiceStatus.EXPIRED, cache.setting(key)?.status)
        assertNull(store().candidate(key, row, null))
    }

    @Test fun maxSevenDaysAndShorterServerExpiryWinOverClientClock() {
        val duration = 7 * 86_400_000L
        val lease = VoiceLease(clip.copy(until = now + duration + 999), now, elapsed, 1)
        assertTrue(lease.valid(elapsed + duration - 1, now + duration - 1, 1))
        assertFalse(lease.valid(elapsed + duration, now + duration, 1))
        assertFalse(lease.valid(elapsed + duration, now, 1))
        assertFalse(lease.copy(binding = clip).valid(elapsed + 60_000, now + 60_000, 1))
    }

    @Test fun replacementIsNotARevocationButAnEmptyPermissionListImmediatelyStopsTheFrozenTrack() {
        val cache = store()
        cache.sync()
        val original = checkNotNull(cache.candidate(key, row, null))
        val playing = checkNotNull(cache.freeze(key, original, ByteArray(1)))
        val next = clip.copy(revision = "v2", permission = "permit2", digest = "b".repeat(64))
        elapsed += 10_000
        cache.sync(next, listOf(clip.permission, next.permission))
        assertTrue(cache.allowed(playing.pin))
        assertEquals(next, cache.candidate(key, row, null)?.binding)
        assertEquals(clip, cache.candidate(key, row, playing.pin)?.binding)
        assertEquals(clip, store().candidate(key, row, playing.pin)?.binding)
        cache.sync(null, listOf(clip.permission))
        assertNull(cache.candidate(key, row, null))
        assertTrue(cache.allowed(playing.pin))
        cache.sync(null, emptyList())
        assertFalse(cache.allowed(playing.pin))
        assertTrue(cache.revoked(playing.pin))
        assertNull(store().candidate(key, row, playing.pin))
    }

    @Test fun damagedReplacementKeepsRecoveryHintWithoutPromotingThePreviousRecording() {
        val cache = store()
        cache.sync()
        val original = checkNotNull(cache.candidate(key, row, null))
        val pin = checkNotNull(cache.freeze(key, original, ByteArray(1))).pin
        val next = clip.copy(revision = "v2", permission = "permit2", digest = "b".repeat(64))
        cache.sync(next, listOf(clip.permission, next.permission))
        val index = temporary.root.resolve(key.key).resolve("clips.json")
        index.writeText(index.readText().replace(next.digest, "bad"))
        val fresh = store()
        assertEquals(VoiceStatus.RETRY, fresh.setting(key)?.status)
        assertNull(fresh.candidate(key, row, null))
        assertEquals(clip, fresh.candidate(key, row, pin)?.binding)
        // 核权后只准旧断点恢复，不能把旧录音当成新的默认，也不再提示修复。
        fresh.sync(null, listOf(clip.permission))
        assertEquals(VoiceStatus.NO_MATCH, fresh.setting(key)?.status)
        val restarted = store()
        assertNull(restarted.setting(key))
        assertNull(restarted.candidate(key, row, null))
        assertEquals(clip, restarted.candidate(key, row, pin)?.binding)
    }

    @Test fun expiringOldCheckpointOfflineDoesNotEraseTheDamagedReplacementHint() {
        val cache = store()
        cache.sync()
        val pin = checkNotNull(cache.freeze(key, checkNotNull(cache.candidate(key, row, null)), ByteArray(1))).pin
        val next = clip.copy(digest = "b".repeat(64), revision = "v2", until = clip.until + 60_000)
        cache.sync(next)
        val index = temporary.root.resolve(key.key).resolve("clips.json")
        index.writeText(index.readText().replace(next.digest, "bad"))
        elapsed += 60_001
        repeat(2) {
            val offline = store()
            assertEquals(VoiceStatus.RETRY, offline.setting(key)?.status)
            assertNull(offline.candidate(key, row, pin))
            assertNull(offline.candidate(key, row, null))
        }
        store().sync(null, emptyList())
        assertNull(store().setting(key))
    }

    @Test fun partialCleanupKeepsRecoveryHintAndOnlyTheUnexpiredCheckpoint() {
        val cache = store()
        cache.sync()
        val first = checkNotNull(cache.freeze(key, checkNotNull(cache.candidate(key, row, null)), ByteArray(1)))
        val second = clip.copy(digest = "b".repeat(64), revision = "v2", until = clip.until + 60_000)
        cache.sync(second)
        val later = checkNotNull(cache.freeze(key, checkNotNull(cache.candidate(key, row, null)), ByteArray(1)))
        val latest = second.copy(digest = "c".repeat(64), revision = "v3")
        cache.sync(latest)
        val index = temporary.root.resolve(key.key).resolve("clips.json")
        index.writeText(index.readText().replace(latest.digest, "bad"))
        elapsed += 60_001
        repeat(2) {
            val offline = store()
            assertEquals(VoiceStatus.RETRY, offline.setting(key)?.status)
            assertNull(offline.candidate(key, row, first.pin))
            assertEquals(second, offline.candidate(key, row, later.pin)?.binding)
            assertNull(offline.candidate(key, row, null))
        }
        store().sync(null, emptyList())
        assertNull(store().setting(key))
    }

    @Test fun stoppedDefaultNeverExtendsOldPin() {
        val cache = store()
        cache.sync()
        val prior = checkNotNull(cache.candidate(key, row, null))
        val playing = checkNotNull(cache.freeze(key, prior, ByteArray(1)))
        elapsed += 59_999
        cache.sync(null)
        assertTrue(cache.allowed(playing.pin))
        elapsed++
        assertFalse(cache.allowed(playing.pin))
        assertNull(cache.candidate(key, row, playing.pin))
    }

    private fun wave(): ByteArray {
        val b = ByteBuffer.allocate(VOICE_WAV_BYTES).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(VOICE_WAV_BYTES - 8).put("WAVEfmt ".toByteArray()).putInt(16)
            .putShort(1).putShort(1).putInt(44100).putInt(88200).putShort(2).putShort(16)
            .put("yxsg".toByteArray()).putInt(10).put("T022-r1/00data".toByteArray()).putInt(4_410_000)
        for (second in listOf(0, 6, 18, 30, 35, 40, 43)) b.putShort(62 + second * 88_200, 3000)
        return b.array()
    }

    @Test fun contentDigestDoesNotReplaceStructuralChecks() {
        val data = wave()
        assertTrue(isVoiceWav(data, voiceHash(data)))
        assertFalse(isVoiceWav(data, "0".repeat(64)))
        for (i in listOf(16, 22, 24, 28, 40, 52, 53, 54, 58, 62 + 35 * 88_200, data.lastIndex)) {
            val changed = data.copyOf()
            if (i == 62 + 35 * 88_200) {
                changed[i] = 0
                changed[i + 1] = 0
            } else changed[i]++
            assertFalse("offset=$i", isVoiceWav(changed, voiceHash(changed)))
        }
        assertFalse(isVoiceWav(data.copyOf(64), voiceHash(data)))
    }

    @Test fun installationAfterOptOutCourseRemovalAndPermissionChangeIsRejected() {
        val bytes = wave()
        val original = clip.copy(digest = voiceHash(bytes))
        val cache = store()
        for (cause in listOf("off", "invalid", "revoked", "changed")) {
            cache.setEnabled(key, true)
            cache.sync(original)
            val staged = cache.stage(key, original, bytes)
            when (cause) {
                "off" -> cache.setEnabled(key, false)
                "invalid" -> cache.retain(key, emptySet())
                "revoked" -> cache.sync(null, emptyList())
                "changed" -> cache.sync(original.copy(revision = "next"))
            }
            try {
                assertTrue(runCatching { cache.install(key, original, staged) }.isFailure)
                assertFalse(temporary.root.walkTopDown().any { it.extension == "wav" })
            } finally {
                staged.delete()
            }
        }
    }

    @Test fun indexWriteFailureDuringPartialInvalidationDropsOnlyOptionalAudio() {
        val cache = store()
        val other = row.copy(courseRecordId = "another")
        val second = clip.copy(courseRecordId = other.courseRecordId)
        cache.accept(key, listOf(row, other), VoiceManifest(now, listOf(clip, second),
            listOf(clip.permission)), elapsed)
        val active = checkNotNull(cache.candidate(key, row, null))
        val playing = checkNotNull(cache.freeze(key, active, ByteArray(1)))
        val dir = temporary.root.resolve(key.key)
        assertTrue(dir.resolve("pending.json").mkdir())
        // 保留一条、删除另一条时模拟临时文件写入失败。调用方必须能继续落地原课程作废及回执。
        cache.retain(key, setOf(row.courseRecordId))
        assertFalse(cache.allowed(playing.pin))
        assertNull(cache.candidate(key, row, null))
        assertNull(store().candidate(key, row, playing.pin))
        assertNull(store().candidate(key, other, null))
    }

    @Test fun interruptedDownloadAndUnreferencedCopiesAreClearedOnRestartAndRevocation() {
        val bytes = wave()
        val binding = clip.copy(digest = voiceHash(bytes))
        val cache = store()
        cache.sync(binding)
        cache.install(key, binding, cache.stage(key, binding, bytes))
        val dir = temporary.root.resolve(key.key)
        val valid = dir.resolve(binding.digest + ".wav")
        val stale = dir.resolve("b".repeat(64) + ".wav")
        val pending = dir.resolve("pending.json")
        valid.copyTo(stale)
        pending.writeText("[]")
        val temp = cache.stage(key, binding, bytes)
        val recovered = store()
        assertFalse(temp.exists())
        assertFalse(stale.exists())
        assertFalse(pending.exists())
        assertTrue(valid.isFile)
        val active = checkNotNull(recovered.candidate(key, row, null))
        assertNotNull(recovered.readPcm(key, active))
        val next = recovered.stage(key, binding, bytes)
        recovered.sync(null, emptyList())
        assertFalse(next.exists())
        assertFalse(valid.exists())
        assertNull(store().candidate(key, row, null))
    }

    @Test fun missingOrCorruptIndexCannotRetainUnownedFilesOrErasePreferences() {
        val dir = temporary.root.resolve(key.key).apply { mkdirs() }
        val marker = temporary.root.resolve("off-" + key.preference).apply { createNewFile() }
        for (index in listOf(null, "bad index")) {
            if (index != null) dir.resolve("clips.json").writeText(index)
            val wav = dir.resolve(clip.digest + ".wav").apply { writeBytes(wave()) }
            val temp = dir.resolve("receiving-5.part").apply { writeText("unfinished") }
            val fresh = store()
            assertFalse(wav.exists())
            assertFalse(temp.exists())
            assertTrue(marker.isFile)
            assertFalse(fresh.enabled(key))
            assertNull(fresh.candidate(key, row, null))
        }
    }

    @Test fun malformedDigestInReadableIndexDoesNotBreakOfflineSettingsOrBlockRefresh() {
        val bytes = wave()
        val binding = clip.copy(digest = voiceHash(bytes))
        val cache = store()
        cache.sync(binding)
        cache.install(key, binding, cache.stage(key, binding, bytes))
        val dir = temporary.root.resolve(key.key)
        val index = dir.resolve("clips.json")
        // JSON 可以解析，但文件名摘要损坏。离线查看设置时不应尝试用它构造路径。
        index.writeText(index.readText().replace(binding.digest, "g" + binding.digest.drop(1)))
        val fresh = store()
        assertNull(fresh.unchecked(key))
        val setting = checkNotNull(fresh.setting(key))
        assertEquals(VoiceStatus.RETRY, setting.status)
        assertTrue(fresh.enabled(key))
        val hint = recordingHint(setting, DevicePrefs(), "another-batch")
        assertTrue(hint.contains("录音暂时不可用"))
        assertTrue(hint.contains("联网后回到「今天」点「刷新」"))
        assertFalse(hint.contains("已保存"))
        assertNull(fresh.candidate(key, row, null))
        assertFalse(dir.resolve(binding.digest + ".wav").exists())
        assertEquals(listOf(binding), fresh.sync(binding))
        fresh.install(key, binding, fresh.stage(key, binding, bytes))
        assertEquals(VoiceStatus.READY, fresh.setting(key)?.status)
    }

    @Test fun truncatedIndexKeepsSwitchUntilTurnedOffOrServerConfirmsNoRecording() {
        val dir = temporary.root.resolve(key.key).apply { mkdirs() }
        val index = dir.resolve("clips.json")
        val other = checkNotNull(login.copy(sessionId = "new-session").voiceScope("user"))
        assertNull(store().setting(key))
        for (bad in listOf("", "[{", "[]")) {
            index.writeText(bad)
            val fresh = store()
            assertNull(fresh.setting(other))
            assertEquals(VoiceStatus.RETRY, fresh.setting(key)?.status)
            assertNull(fresh.candidate(key, row, null))
            assertEquals(VoiceStatus.RETRY, store().setting(key)?.status)
            fresh.sync(null, emptyList())
            assertEquals(VoiceStatus.NO_MATCH, fresh.setting(key)?.status)
            assertNull(store().setting(key))
        }
        index.writeText("[")
        val fresh = store()
        fresh.setEnabled(key, false)
        assertEquals(VoiceStatus.OFF, store().setting(key)?.status)
        assertFalse(index.exists())
    }

    @Test fun damagedIndexCannotOutliveRemovalOfAllCourses() {
        val dir = temporary.root.resolve(key.key).apply { mkdirs() }
        dir.resolve("clips.json").writeText("[")
        val fresh = store()
        fresh.retain(key, emptySet())
        assertEquals(VoiceStatus.NO_MATCH, fresh.setting(key)?.status)
        assertNull(store().setting(key))
    }

    @Test fun sameLengthCorruptionClearsReadyStateAndAllowsRepair() {
        val cache = store()
        val bytes = wave()
        val binding = clip.copy(digest = voiceHash(bytes))
        cache.sync(binding)
        cache.install(key, binding, cache.stage(key, binding, bytes))
        assertEquals(VoiceStatus.READY, cache.setting(key)?.status)
        val file = temporary.root.resolve(key.key).resolve(binding.digest + ".wav")
        file.writeBytes(bytes.copyOf().apply { this[31]++ })
        file.setLastModified(file.lastModified() + 2_000L)
        assertEquals(binding, cache.unchecked(key))
        assertFalse(cache.checked(key, binding, cache.verifyStored(key, binding)))
        assertEquals(VoiceStatus.RETRY, cache.setting(key)?.status)
        assertTrue(recordingHint(checkNotNull(store().setting(key)), DevicePrefs(), null).contains("录音暂时不可用"))
        assertEquals(listOf(binding), cache.sync(binding))
        cache.install(key, binding, cache.stage(key, binding, bytes))
        assertEquals(VoiceStatus.READY, cache.setting(key)?.status)
    }

    @Test fun matchingRequiresActualCourseAndUnchangedNarrationAndWindow() = runTest {
        val json = Json { ignoreUnknownKeys = true }
        val raw = File("src/androidTest/assets/voice-course.json").readText()
        val source = json.decodeFromString<CourseDto>(raw)
        val provider = QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }, json)
        try {
            val plan = provider.buildPlayerPlan(raw, json.encodeToString(PlaybackSettingsDto.serializer(), PlaybackSettingsDto()), null)
            assertTrue(source.hasRecordedWindow())
            assertTrue(clip.matchesPlan(plan))
            assertFalse(clip.matchesPlan(plan.copy(course = source.copy(age = "a13"))))
            assertFalse(clip.matchesPlan(plan.copy(course = source.copy(source = source.source.copy(half = true)))))
            assertFalse(clip.matchesPlan(plan.copy(course = source.copy(source = source.source.copy(day = "D")))))
            val events = plan.timeline.events
            val at = events.indexOfFirst { it.phaseGroup == clip.phaseGroup }
            for (change in listOf(events[at].copy(narration = "改过的讲解"), events[at].copy(itemIndex = 4),
                events[at].copy(beatDur = 0.5), events[at].copy(voice = "1"), events[at].copy(phaseGroup = "other"))) {
                val modified = events.toMutableList().apply { set(at, change) }
                assertFalse(clip.matchesPlan(plan.copy(timeline = plan.timeline.copy(events = modified))))
            }
        } finally {
            provider.close()
        }
    }

    @Test fun playbackOptionsKeepTheRecordingStatusAndRecoveryStepsVisible() {
        val ready = VoiceSetting("user", "key", VoiceStatus.READY, setOf("batch"))
        val refresh = "联网后回到「今天」点「刷新」"
        for (forced in listOf(false, true)) for (volume in listOf(0, 1)) {
            val prefs = DevicePrefs(forceOfflineVoice = forced, voiceVol = volume)
            fun hint(status: VoiceStatus, batch: String? = null): String {
                val text = recordingHint(ready.copy(status = status), prefs, batch)
                assertEquals(text, forced, text.contains("关闭「只用内置短口令」"))
                assertEquals(text, volume == 0, text.contains("静音") && text.contains("调高"))
                assertTrue(text, text.contains("清除本档案的本机录音"))
                return text
            }
            for ((status, reason) in listOf(
                VoiceStatus.RETRY to "录音暂时不可用", VoiceStatus.NO_SPACE to "腾出空间",
                VoiceStatus.EXPIRED to "联网更新", VoiceStatus.DEFERRED to "暂未下载",
            )) {
                val text = hint(status)
                assertTrue(text, text.contains(reason) && text.contains(refresh))
                if (forced) assertTrue(text, text.indexOf("关闭「只用内置短口令」") < text.indexOf(refresh))
                assertFalse(text, text.contains("已保存"))
            }
            assertTrue(hint(VoiceStatus.DOWNLOADING).contains("正在准备录音"))
            for (state in listOf(VoiceStatus.RETRY, VoiceStatus.DOWNLOADING)) {
                assertFalse(hint(state).contains("照常跟练"))
                assertTrue(hint(state).contains("能否开练请按「今天」的提示核对"))
            }
            for (text in listOf(hint(VoiceStatus.NO_MATCH), hint(VoiceStatus.READY, "other"))) {
                assertTrue(text, text.contains("没有对应的自录讲解"))
                assertFalse(text, text.contains("自动播放") || text.contains("刷新"))
            }
            val saved = hint(VoiceStatus.READY, "batch")
            assertTrue(saved.contains("已保存到本机"))
            assertEquals(!forced && volume > 0, saved.contains("自动播放"))

            val off = recordingHint(ready.copy(status = VoiceStatus.OFF), prefs, null)
            assertTrue(off.contains("已清除") && off.contains("重新开启"))
            assertFalse(off.contains("重试") || off.contains("调高") || off.contains("短口令"))
        }
    }
}
