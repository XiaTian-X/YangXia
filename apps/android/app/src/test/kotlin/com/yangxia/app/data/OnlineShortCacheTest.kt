package com.yangxia.app.data

import com.yangxia.app.audio.OnlineShortAudio
import com.yangxia.app.audio.ShortVoiceBank
import com.yangxia.app.network.OnlineShortBinding
import com.yangxia.app.network.OnlineShortManifest
import com.yangxia.app.network.unpack
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.CourseSourceDto
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.ui.screens.shortHint
import java.nio.ByteBuffer
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** 只在临时目录用合成摘要、测试解码器与假时钟验索引。真实格式、时窗及逐条采样由音频层另验。 */
class OnlineShortCacheTest {
    @get:Rule val tmp = TemporaryFolder()
    private val now = 1_800_000_000_000L
    private var time = 0L
    private var offset = 0L
    private val key = VoiceScope("p", "a".repeat(64), "p")
    private val row = CachedCourseEntity("r", "p", "c", "合成课", 1, 1, "A", false, "snap",
        "{}", null, "active", null, "t", batchId = "batch")
    private val index = """{"pcmSha256":"${"b".repeat(64)}"}""".toByteArray()
    private fun frame(n: Int = 1) = ByteBuffer.allocate(index.size + 5).putInt(index.size).put(index).put(n.toByte()).array()
    private fun clip(n: Int = 1, series: String = "s") = OnlineShortBinding(
        "r", "batch", "snap", "permit$n", now + 60_000L, series, "rev$n", n.toLong(), "female",
        voiceHash(byteArrayOf(n.toByte())), "c".repeat(64), voiceHash(index), voiceHash(byteArrayOf(n.toByte())),
        "b".repeat(64), index.size, 1, "synthetic",
    )
    private fun audio(n: Int) = OnlineShortAudio(ShortVoiceBank(emptyMap()), clip(n).contentId, clip(n).compatId)
    private fun store(boot: Int = 1, local: Int? = null) = OnlineShortCache(tmp.root, boot, { time },
        { now + time + offset }, { local?.let(::audio) }, { _, data, _ -> audio(data.single().toInt()) })
    private fun OnlineShortCache.sync(
        vararg clips: OnlineShortBinding, allowed: List<String> = clips.map { it.permission },
        rows: List<CachedCourseEntity> = listOf(row),
    ) = accept(key, rows, OnlineShortManifest(now + time, allowed.distinct(), clips.toList()), time)
    private fun OnlineShortCache.item(n: Int = 1) = setting(key, null)!!.choices.single { it.sequence == n.toLong() }
    private fun OnlineShortCache.lease(n: Int = 1) = checkNotNull(candidate(key, item(n)))
    private fun OnlineShortCache.install(n: Int = 1) {
        val target = lease(n)
        install(key, target, stage(key, target.clip, frame(n)))
    }
    private fun OnlineShortCache.start(course: String = "r") =
        resolve(key, course, "snap", "female", null, false)
    private fun OnlineShortCache.resume(pin: String?) =
        resolve(key, "r", "snap", "female", pin, true)

    @Test fun onlyFourStartingEditionsOfWholeCoursesAndNoLectureRequired() {
        val standard = CourseSourceDto(product = "18-39岁-居家版", phase = "起始", type = "标准", day = "A",
            plan = "yangxia.plans/1", templates = "v2026.12.13")
        for ((years, age) in listOf("18-39" to "a18", "40-64" to "a40")) {
            for (venue in listOf("居家版", "纯徒手版")) for (day in listOf("A", "B", "C", "D")) {
                val s = standard.copy(day = day, product = "${years}岁-$venue")
                assertTrue(CourseDto(source = s, age = age).acceptsOnlineShort())
            }
        }
        for (source in listOf(standard.copy(offlineId = "offline"), standard.copy(phase = "稳定"), standard.copy(day = "other"), standard.copy(half = true),
            standard.copy(variant = "lower"), standard.copy(type = "减量"), standard.copy(week = 5),
            standard.copy(product = "18-39岁-健身房版"), standard.copy(templates = "unknown"))) {
            assertFalse(CourseDto(source = source).acceptsOnlineShort())
        }
        assertFalse(CourseDto(source = standard, age = "a40").acceptsOnlineShort())
        assertFalse(CourseDto(source = standard, edited = true).acceptsOnlineShort())
    }

    @Test fun canonicalFrameAndIndependentFileHashesAreMandatory() {
        val file = frame()
        assertArrayEquals(index, clip().unpack(file).first)
        for (bad in listOf(file.copyOf(1), frame(2), file + 0.toByte(), frame().apply { this[3] = 0 })) {
            assertThrows(IllegalArgumentException::class.java) { clip().unpack(bad) }
        }
        for (bad in listOf(clip().copy(gzipBytes = Int.MAX_VALUE), clip().copy(manifestBytes = 1_048_577),
            clip().copy(manifestSha256 = "b".repeat(64)), clip().copy(sourceKind = "custom"),
            clip().copy(pcmSha256 = "a".repeat(64)), clip().copy(timbre = "other"))) {
            assertThrows(IllegalArgumentException::class.java) { bad.unpack(file) }
        }
    }

    @Test fun bundledNeedsBothDigestsAndNeverConfirmsARecordingByItself() {
        val cache = store(local = 1)
        cache.sync(clip())
        assertTrue(cache.item().bundled)
        assertFalse(cache.item().installed)
        assertNull(cache.revision(key, "r", "snap", "female"))
        val imposter = clip().copy(releaseSeq = 999, seriesId = "another", revision = "other", permission = "other",
            sourceKind = "recorded", default = true)
        cache.sync(clip(), imposter.copy(default = false))
        // 没有家庭推荐时不按无关系列的序号重排。设推荐只影响展示，不确认声源。
        assertEquals(listOf(1L, 999L), cache.setting(key, null)?.choices?.map { it.sequence })
        assertNull(cache.revision(key, "r", "snap", "female"))
        cache.sync(clip(), imposter)
        val choices = checkNotNull(cache.setting(key, null)).choices
        assertEquals(listOf(999L, 1L), choices.map { it.sequence })
        assertTrue(choices.first().recommended && choices.none { it.selected || it.installed })
        assertNull(cache.revision(key, "r", "snap", "female"))
        assertNull(cache.revision(key, "r", "snap", "male"))
        assertNull(cache.revision(key, "r", "other", "female"))
        assertFalse(tmp.root.walk().any { it.extension == "pack" })
        cache.sync(clip(), allowed = emptyList())
        assertNull(cache.revision(key, "r", "snap", "female"))
        val other = store()
        other.sync(clip(2).copy(compatId = "a".repeat(64)))
        assertFalse(store(local = 2).item(2).bundled)
    }

    @Test fun courseBatchSnapshotGrantAndSessionRemainIsolated() {
        val cache = store()
        for (invalid in listOf(row.copy(status = "invalidated"), row.copy(parts = 2), row.copy(variant = "half"),
            row.copy(snapshotHash = "bad"), row.copy(half = true), row.copy(batchId = "bad"), row.copy(profileId = "q"))) {
            cache.sync(clip(), rows = listOf(invalid))
            assertTrue(cache.setting(key, null)?.choices.isNullOrEmpty())
        }
        cache.sync(clip())
        val choice = cache.item()
        assertNull(cache.candidate(key.copy(key = "b".repeat(64)), choice))
        assertNull(cache.candidate(key, choice.copy(scope = "other")))
        cache.install()
        val preview = checkNotNull(cache.preview(key, cache.lease()))
        cache.forgetExcept(setOf(key.copy(key = "c".repeat(64))))
        assertFalse(preview.allowed())
        assertFalse(tmp.root.walk().any { it.extension == "pack" })
    }

    @Test fun downloadOnceForTwoCoursesButNoAutomaticActivationOrPreviewsAsPins() {
        val cache = store()
        val other = row.copy(courseRecordId = "r2")
        val second = clip().copy(courseRecordId = "r2", permission = "separate")
        cache.sync(clip(), second, rows = listOf(row, other))
        cache.install()
        assertEquals(1, tmp.root.walk().count { it.extension == "pack" })
        val sample = checkNotNull(cache.preview(key, cache.lease()))
        assertTrue(sample.allowed())
        assertNull(cache.revisionForPin(key, sample.pin))
        assertNull(cache.revision(key, "r", "snap", "female"))
        assertNull(cache.resume(sample.pin))
        assertNull(cache.start())
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val a = checkNotNull(cache.start())
        val b = checkNotNull(cache.start("r2"))
        assertNotEquals(a.pin, b.pin)
        assertEquals("rev1", cache.revisionForPin(key, a.pin))
        assertNull(cache.revisionForPin(key.copy(key = "b".repeat(64)), a.pin))
        assertNull(cache.resolve(key, "r", "snap", "female", null, false, batch = "wrong"))
        assertNull(cache.resume(null))
        assertNull(cache.resume(b.pin))
        assertNotNull(store().resume(a.pin))
        cache.sync(second, rows = listOf(row, other))
        assertFalse(a.allowed())
        assertNull(cache.revisionForPin(key, a.pin))
        assertTrue(b.allowed())
        assertNull(cache.resume(a.pin))
        assertNotNull(cache.start("r2"))
    }

    @Test fun sharedMediaDistinguishesSelectedAliasAndFrozenReferencesAndDeleteAffectsBoth() {
        val cache = store()
        val original = clip()
        val alias = clip(2, "another").copy(contentId = original.contentId)
        cache.sync(original, alias)
        cache.install()
        assertEquals(2, cache.item(2).sharedVersions)
        assertTrue(cache.item(2).installed)
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        assertTrue(cache.item(2).selectedElsewhere)
        assertFalse(cache.item(2).frozen)
        cache.change(key, cache.lease(2), OnlineShortAction.DELETE)
        assertTrue(cache.item().installed)
        checkNotNull(cache.start())
        assertTrue(cache.item(2).frozen)
        cache.change(key, cache.lease(2), OnlineShortAction.USE)
        cache.change(key, cache.lease(2), OnlineShortAction.RESTORE)
        assertFalse(cache.item().selectedElsewhere)
        assertFalse(cache.item().frozen)
        cache.change(key, cache.lease(2), OnlineShortAction.DELETE)
        assertFalse(cache.item().installed)
        assertFalse(cache.item(2).installed)
    }

    @Test fun sharingIsCountedByEditionNotCourseAndOldDeleteDoesNotAffectANewAlias() {
        val cache = store()
        val anotherRow = row.copy(courseRecordId = "one-more")
        val original = clip()
        cache.sync(original, original.copy(courseRecordId = "one-more"), rows = listOf(row, anotherRow))
        cache.install()
        val single = cache.item()
        assertEquals(1, single.sharedVersions)
        cache.sync(original, clip(2).copy(contentId = original.contentId))
        assertNull(cache.candidate(key, single))
        assertEquals(2, cache.item().sharedVersions)
    }

    @Test fun stopAllowsOnlyOriginalPinUntilOriginalDeadlineAndWithdrawalWinsImmediately() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val playing = checkNotNull(cache.start())
        time = 10_000L
        cache.sync(allowed = listOf("permit1"))
        assertNull(cache.start())
        assertTrue(playing.allowed())
        assertNotNull(store().resume(playing.pin))
        cache.sync()
        assertFalse(playing.allowed())
        assertNull(store().resume(playing.pin))
        assertEquals(ShortNotice.REVOKED, cache.setting(key, null)?.notice)
    }

    @Test fun stoppingTheLatestWhileAnEarlierEditionRemainsDoesNotPermitNewStarts() {
        val cache = store()
        cache.sync(clip(), clip(2))
        cache.install(2)
        val selected = cache.lease(2)
        cache.change(key, selected, OnlineShortAction.USE)
        val stale = cache.item(2)
        val playing = checkNotNull(cache.start())
        time = 10_000L
        cache.sync(clip(), allowed = listOf("permit1", "permit2"))
        assertEquals(ShortNotice.STOPPED, cache.setting(key, null)?.notice)
        assertNull(cache.candidate(key, stale))
        cache.change(key, selected, OnlineShortAction.USE)
        assertNull(cache.start())
        assertNull(store().revision(key, "r", "snap", "female"))
        assertTrue(playing.allowed())
        assertNotNull(store().resume(playing.pin))
        cache.sync(clip())
        assertFalse(playing.allowed())
        assertNull(store().resume(playing.pin))
    }

    @Test fun conflictingCopyOfSelectedRevisionCannotUseTheOriginalForNewStarts() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val playing = checkNotNull(cache.start())
        time = 10_000L
        val conflict = clip().copy(contentId = "d".repeat(64), until = now + 120_000L)
        cache.sync(clip(), conflict)
        assertEquals(ShortNotice.CONFLICT, cache.setting(key, null)?.notice)
        assertNull(cache.start())
        assertNotNull(cache.resume(playing.pin))
        time = 60_000L
        assertNull(store().resume(playing.pin))
    }

    @Test fun familyRecommendationDoesNotSwitchAnExplicitChoiceOrCompareSeriesNumbers() {
        val cache = store()
        val primary = clip(7, "12345678-source")
        val family = clip(1, "87654321-source").copy(default = true)
        cache.sync(primary, family)
        fun choices() = cache.setting(key, null)!!.choices
        assertEquals(listOf("87654321", "12345678"), choices().map { it.edition })
        assertTrue(choices().first().recommended)
        assertTrue(choices().none { it.selected || it.installed })
        assertNull(cache.start())
        cache.install(7)
        cache.change(key, cache.lease(7), OnlineShortAction.USE)
        cache.sync(primary, family)
        assertEquals("12345678", choices().first().edition)
        assertTrue(choices().first().selected)
        assertEquals("rev7", cache.revision(key, "r", "snap", "female"))
        cache.sync(primary.copy(default = true), family.copy(default = false))
        assertTrue(choices().first().recommended)
        assertEquals("rev7", cache.revision(key, "r", "snap", "female"))
    }

    @Test fun identicalShortSeriesCodesExpandToDistinctFullCodes() {
        val cache = store()
        cache.sync(clip(1, "abcd1234-one"), clip(2, "abcd1234-two").copy(releaseSeq = 1L),
            clip(3, "xyz12345-other").copy(releaseSeq = 1L))
        val entries = cache.setting(key, null)!!.choices
        assertEquals(listOf("abcd1234-one", "abcd1234-two", "xyz12345"), entries.map { it.edition })
        assertTrue(entries.none { it.selected || it.recommended })
    }

    @Test fun onlyTheAffectedVoiceIsMarkedWhenOneStopsAndTheOtherStaysSelected() {
        val cache = store()
        val female = clip()
        val male = clip(2, "male-series").copy(timbre = "male")
        cache.sync(female, male)
        for (n in 1..2) {
            cache.install(n)
            cache.change(key, cache.lease(n), OnlineShortAction.USE)
        }
        val playing = checkNotNull(cache.resolve(key, "r", "snap", "male", null, false))
        cache.sync(female, allowed = listOf("permit1", "permit2"))
        assertEquals(mapOf("male" to ShortNotice.STOPPED), cache.setting(key, null)?.toneNotices)
        assertTrue(cache.item().selected)
        // 同一课次不能同时开两练。这里只核女声下一课的选用，不提前替换男声的原断点。
        assertEquals("rev1", cache.revision(key, "r", "snap", "female"))
        assertTrue(playing.allowed())
        cache.sync(female)
        assertEquals(mapOf("male" to ShortNotice.REVOKED), cache.setting(key, null)?.toneNotices)
        assertFalse(playing.allowed())
        assertTrue(cache.item().selected)
    }

    @Test fun blockingContentClearsEveryAliasAndPendingFileBeforeConflictAndPreventsReplay() {
        val cache = store()
        val first = clip()
        val other = clip(2, "other").copy(timbre = "male", contentId = first.contentId)
        val safe = clip(3, "safe")
        cache.sync(first, other, safe)
        cache.install()
        cache.install(3)
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val original = checkNotNull(cache.start())
        val audition = checkNotNull(cache.preview(key, cache.lease()))
        val pending = cache.lease()
        val staged = cache.stage(key, pending.clip, frame())
        val denied = setOf(first.contentId)
        assertEquals(setOf("male", "female"), cache.matchedTones(key, denied))
        val conflict = first.copy(contentId = "e".repeat(64))
        cache.accept(key, listOf(row), OnlineShortManifest(now, listOf("permit1", "permit2", "permit3"),
            listOf(first, other, conflict, safe), blockedContentIds = denied.toList()), time)
        assertFalse(original.allowed())
        assertFalse(audition.allowed())
        assertNull(cache.resume(original.pin))
        assertNull(store().resume(original.pin))
        assertFalse(staged.exists())
        assertThrows(IllegalArgumentException::class.java) { cache.install(key, pending, staged) }
        assertThrows(IllegalArgumentException::class.java) { cache.stage(key, pending.clip, frame()) }
        assertEquals(1, tmp.root.walk().count { it.extension == "pack" })
        val alias = first.copy(revision = "later", permission = "new", seriesId = "new", sourceKind = "recorded")
        cache.sync(alias, safe)
        assertTrue(cache.setting(key, null)!!.choices.single().installed)
        assertEquals("safe", cache.setting(key, null)!!.choices.single().edition)
        cache.change(key, cache.lease(3), OnlineShortAction.USE)
        assertEquals(safe.contentId, cache.start()?.audio?.contentId)
    }

    @Test fun blockingCachedContentDoesNotAffectTheOtherProfileOrASeparateLocalAsset() {
        val cache = store(local = 2)
        val second = key.copy(key = "b".repeat(64), profileId = "other")
        val manifest = OnlineShortManifest(now, listOf("permit1", "permit2"), listOf(clip(), clip(2, "own")))
        cache.accept(second, listOf(row.copy(profileId = "other")), manifest, time)
        cache.sync(clip(), clip(2, "own"))
        cache.blockContent(key, setOf(clip().contentId))
        assertTrue(cache.setting(key, null)!!.choices.single().bundled)
        assertEquals(2, cache.setting(second, null)!!.choices.size)
        cache.blockContent(key, setOf(clip(2).contentId))
        cache.sync(clip(), clip(2, "own"))
        assertTrue(cache.setting(key, null)?.choices.isNullOrEmpty())
    }

    @Test fun renewalDoesNotExtendAPreviousStartAndShorterExpiryAlsoAffectsTheCurrentPlayer() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val first = checkNotNull(cache.start())
        time = 10_000L
        cache.sync(clip().copy(until = now + 120_000L))
        time = 60_000L
        assertFalse(first.allowed())
        assertNull(store().resume(first.pin))
        val second = checkNotNull(cache.start())
        cache.sync(clip().copy(until = now + 65_000L))
        time = 64_999L
        assertTrue(second.allowed())
        time++
        assertFalse(second.allowed())
        assertNull(store().resume(second.pin))
    }

    @Test fun correctingTheClockDoesNotReplayThePreviousPin() {
        val cache = store()
        cache.onExpired = cache::abandon
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val first = checkNotNull(cache.start())
        offset = 301_000L
        assertFalse(first.allowed())
        offset = 0L
        assertNull(store().resume(first.pin))
        assertNotNull(cache.start())
    }

    @Test fun coldStartTimeJumpRebootAndMaximumPeriodCannotRenewPins() {
        val cache = store()
        cache.sync(clip().copy(until = now + 9 * 86_400_000L))
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val playing = checkNotNull(cache.start())
        assertNull(store(boot = 2).resume(playing.pin))
        offset = 301_000L
        assertNull(store().resume(playing.pin))
        offset = 0L
        time = 7 * 86_400_000L - 1
        assertTrue(playing.allowed())
        time++
        assertFalse(playing.allowed())
        assertNull(cache.start())
        assertEquals(ShortNotice.EXPIRED, cache.setting(key, null)?.notice)
    }

    @Test fun onlyAnActualResumeReferenceProtectsAnOldDownloadAfterSwitching() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val playing = checkNotNull(cache.start())
        cache.sync(clip(), clip(2))
        cache.install(2)
        cache.change(key, cache.lease(2), OnlineShortAction.USE)
        cache.releaseUnused(key, playing.pin)
        assertTrue(cache.item().frozen)
        assertNotNull(cache.resume(playing.pin))
        cache.releaseUnused(key, null)
        assertFalse(playing.allowed())
        assertFalse(cache.item().frozen)
        assertNull(store().resume(playing.pin))
        cache.change(key, cache.lease(), OnlineShortAction.DELETE)
        assertFalse(cache.item().installed)
        assertTrue(cache.item(2).installed && cache.item(2).selected)
    }

    @Test fun separateSelectionFrozenUntilExplicitRestoreAndDeleteDoesNotTouchAnotherRevision() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val pin = checkNotNull(cache.start())
        cache.sync(clip(), clip(2))
        assertNotNull(cache.setting(key, null)?.update("female"))
        cache.change(key, cache.lease(2), OnlineShortAction.DISMISS)
        assertNull(store().setting(key, null)?.update("female"))
        cache.install(2)
        assertEquals("rev1", cache.revision(key, "r", "snap", "female"))
        cache.change(key, cache.lease(2), OnlineShortAction.USE)
        assertEquals("rev2", cache.revision(key, "r", "snap", "female"))
        assertEquals(pin.audio.contentId, cache.resume(pin.pin)?.audio?.contentId)
        assertTrue(pin.allowed())
        cache.change(key, cache.lease(), OnlineShortAction.DELETE)
        assertEquals(2, tmp.root.walk().count { it.extension == "pack" })
        cache.change(key, cache.lease(2), OnlineShortAction.RESTORE)
        assertFalse(pin.allowed())
        assertNull(cache.start())
        cache.change(key, cache.lease(), OnlineShortAction.DELETE)
        assertFalse(cache.item().installed)
        assertTrue(cache.item(2).installed)
    }

    @Test fun lateUploadRollbackAndSequenceCollisionPreservePreviousChoiceWithoutAutoChange() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        cache.sync(clip(), clip(2))
        val two = cache.lease(2)
        val staged = cache.stage(key, two.clip, frame(2))
        cache.sync(clip(), clip(2), clip(3))
        assertThrows(IllegalArgumentException::class.java) { cache.install(key, two, staged) }
        assertEquals("rev1", cache.revision(key, "r", "snap", "female"))
        val reset = store()
        reset.sync(clip())
        assertFalse(staged.exists())
        assertEquals(ShortNotice.CONFLICT, reset.setting(key, null)?.notice)
        assertTrue(reset.item().selected)
        val changed = clip(3).copy(contentId = "d".repeat(64))
        time = 10_000L
        reset.sync(clip().copy(until = now + 120_000L), changed)
        assertEquals(ShortNotice.CONFLICT, reset.setting(key, null)?.notice)
        assertTrue(reset.item().selected)
        assertEquals(now + 60_000L, reset.item().until)
        val playing = checkNotNull(reset.start())
        // 原版只剩在练资格，不能把继续播放用的许可当成新开练选项。
        reset.sync(changed, allowed = listOf("permit1", "permit3"))
        assertNull(reset.start())
        assertNotNull(reset.resume(playing.pin))
        assertFalse(tmp.root.walk().any { it.name.endsWith(".part") })
    }

    @Test fun sameContentRepackedUsesOriginalOffsetsAndNewApkCanReplaceOnlyUnpinnedCopies() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val original = checkNotNull(cache.start())
        val repack = clip().copy(gzipSha256 = "f".repeat(64), gzipBytes = 90, pcmSha256 = "e".repeat(64))
        cache.sync(repack)
        assertTrue(cache.item().installed)
        assertTrue(cache.item().selected)
        assertEquals("rev1", cache.revision(key, "r", "snap", "female"))
        assertNull(cache.setting(key, null)?.notice)
        val updatedApp = store(local = 1)
        updatedApp.sync(repack)
        assertTrue(updatedApp.item().bundled)
        assertNotNull(updatedApp.resume(original.pin))
        assertEquals(1, tmp.root.walk().count { it.extension == "pack" })
        updatedApp.abandon(key, original.pin)
        updatedApp.sync(repack)
        assertNull(updatedApp.resume(original.pin))
        assertFalse(tmp.root.walk().any { it.extension == "pack" })
        assertTrue(updatedApp.item().selected)
        assertEquals("rev1", updatedApp.revision(key, "r", "snap", "female"))
        updatedApp.change(key, updatedApp.lease(), OnlineShortAction.RESTORE)
        assertNull(updatedApp.revision(key, "r", "snap", "female"))
    }

    @Test fun invalidPlaybackNeverResumesFromARepairedCopy() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val playing = checkNotNull(cache.start())
        tmp.root.walk().single { it.extension == "pack" }.writeBytes(frame(2))
        assertNull(cache.resume(playing.pin))
        assertFalse(playing.allowed())
        cache.install()
        assertNull(store().resume(playing.pin))
        assertNotNull(cache.start())
    }

    @Test fun badBytesAndDanglingWritesAreNeverTreatedAsPlayable() {
        val cache = store()
        cache.sync(clip())
        cache.install()
        cache.change(key, cache.lease(), OnlineShortAction.USE)
        val file = tmp.root.walk().single { it.extension == "pack" }
        file.writeBytes(frame(2))
        assertNull(cache.start())
        assertEquals(ShortNotice.INVALID, cache.setting(key, null)?.notice)
        val indexFile = tmp.root.walk().single { it.name == "index.json" }
        indexFile.writeText("{")
        val cold = store()
        assertEquals(ShortNotice.INVALID, cold.setting(key, null)?.notice)
        assertNull(cold.start())
        assertFalse(file.exists())
        cold.sync(clip())
        assertNull(cold.start())
        assertNull(cold.setting(key, null)?.notice)
        assertFalse(cold.item().installed)
    }

    @Test fun unknownRelationshipIsNotAnUpgradeAndFailuresShowWhereToContinue() {
        val cache = store(local = 2)
        cache.sync(clip())
        assertNull(cache.setting(key, null)?.update("female"))
        cache.sync(clip(3).copy(supersedes = clip(2).contentId))
        assertNotNull(cache.setting(key, null)?.update("female"))
        assertTrue(ShortNotice.RETRY.shortHint().contains("今天"))
        assertTrue(ShortNotice.CONFLICT.shortHint().contains("管理员"))
        assertTrue(ShortNotice.SPACE.shortHint().contains("删除"))
        assertTrue(ShortNotice.EXPIRED.shortHint().contains("刷新"))
    }
}
