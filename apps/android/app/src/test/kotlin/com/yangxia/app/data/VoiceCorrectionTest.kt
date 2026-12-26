package com.yangxia.app.data

import com.yangxia.app.day.dayJson
import com.yangxia.app.network.VoiceBinding
import com.yangxia.app.network.VoiceManifest
import com.yangxia.app.player.CourseDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DevicePrefs
import com.yangxia.app.ui.screens.recordingHint
import java.io.File
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class VoiceCorrectionTest {
    @get:Rule val temporary = TemporaryFolder()
    private val scope = VoiceScope("sample", "1".repeat(64), "2".repeat(64))
    private val now = 1_800_000_000_000L
    private var elapsed = 0L
    private fun open() = VoiceCache(temporary.root, 1, { elapsed }, { now + elapsed })
    private val old = CachedCourseEntity("original", scope.profileId, "course", "示例", 1, 1, "A",
        false, "snapshot", "{}", null, "active", null, "t", batchId = "batch")
    private val clip = VoiceBinding(old.courseRecordId, old.batchId, old.snapshotHash, 0, "ex-0-explain",
        "de39d9bff0248704437dda46ebca90ef931ba8a6b6bfc37afa2719990d9da5a6",
        "revision", "a".repeat(64), "permission", now + 60_000)
    private fun VoiceCache.receive(vararg rows: CachedCourseEntity) {
        val clips = rows.map { clip.copy(courseRecordId = it.courseRecordId, batchId = it.batchId,
            snapshotHash = it.snapshotHash) }
        accept(scope, rows.toList(), VoiceManifest(now + elapsed, clips, listOf(clip.permission)), elapsed)
    }

    @Test fun editedCourseCannotReuseTheOriginalWindow() {
        val course = dayJson.decodeFromString<CourseDto>(File("src/androidTest/assets/voice-course.json").readText())
        assertTrue(course.hasRecordedWindow())
        assertTrue(course.copy(edited = false).hasRecordedWindow())
        assertFalse(course.copy(edited = true).hasRecordedWindow())
    }

    @Test fun enablingWithoutAMatchingCourseSettlesAndDoesNotChangeTheSwitch() {
        val cache = open()
        cache.retain(scope, emptySet())
        assertNull(cache.setting(scope))
        cache.setEnabled(scope, false)
        cache.retain(scope, emptySet())
        assertEquals(VoiceStatus.OFF, cache.setting(scope)?.status)
        cache.setEnabled(scope, true)
        assertEquals(VoiceStatus.DOWNLOADING, cache.setting(scope)?.status)
        // VoiceSync 发现没有匹配课程，不会再请求清单或收到下载结果。
        cache.retain(scope, emptySet())
        val result = checkNotNull(cache.setting(scope))
        assertEquals(VoiceStatus.NO_MATCH, result.status)
        assertTrue(recordingHint(result, DevicePrefs(), null).contains("没有对应"))
        assertTrue(cache.enabled(scope))
        val settled = cache.changed.value
        cache.retain(scope, emptySet())
        assertEquals(settled, cache.changed.value)
        cache.receive(old)
        assertEquals(VoiceStatus.DOWNLOADING, cache.setting(scope)?.status)
    }

    @Test fun invalidationClearsAnExpiredPromptWhenThereIsNoCourseLeft() {
        val cache = open()
        cache.receive(old)
        elapsed = 60_000
        assertEquals(VoiceStatus.EXPIRED, cache.setting(scope)?.status)
        cache.retain(scope, emptySet())
        assertEquals(VoiceStatus.NO_MATCH, cache.setting(scope)?.status)
    }

    @Test fun onlyTheInvalidatedCourseLosesItsOfflineCheckpointEvenForIdenticalAudio() {
        val cache = open()
        val other = old.copy(courseRecordId = "other", batchId = "otherbatch", snapshotHash = "othercopy")
        cache.receive(old, other)
        // 这里只测已校验后的许可交接，不读真人音频。
        fun pin(row: CachedCourseEntity) = checkNotNull(
            cache.freeze(scope, checkNotNull(cache.candidate(scope, row, null)), byteArrayOf(0, 0))
        ).pin
        val originalPin = pin(old)
        val otherPin = pin(other)
        val late = checkNotNull(cache.candidate(scope, old, originalPin))
        cache.retain(scope, setOf(other.courseRecordId))
        assertFalse(cache.allowed(originalPin))
        assertNull(cache.freeze(scope, late, byteArrayOf(0, 0)))
        assertTrue(cache.allowed(otherPin))

        val restarted = open()
        assertNull(restarted.candidate(scope, old, originalPin))
        assertNull(restarted.candidate(scope, old, null))
        assertEquals(otherPin, restarted.candidate(scope, other, otherPin)?.pin)
        val replacement = old.copy(courseRecordId = "new", batchId = "newbatch", snapshotHash = "newcopy")
        assertNull(restarted.candidate(scope, replacement, null))
        restarted.receive(replacement, other)
        assertNull(restarted.candidate(scope, replacement, originalPin))
        assertNotEquals(originalPin, checkNotNull(restarted.candidate(scope, replacement, null)).pin)
        assertEquals(otherPin, restarted.candidate(scope, other, otherPin)?.pin)
    }
}
