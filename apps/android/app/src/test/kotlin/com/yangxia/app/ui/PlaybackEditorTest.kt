package com.yangxia.app.ui

import com.yangxia.app.data.PlaybackPreferences
import com.yangxia.app.data.PlaybackSnapshot
import com.yangxia.app.data.SavedPlayback
import com.yangxia.app.data.samePlayback
import com.yangxia.app.data.matchesPlayback
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.player.CoachingDto
import com.yangxia.app.player.CourseDto
import com.yangxia.app.player.PlaybackSettingsDto
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class PlaybackEditorTest {
    private val initial = PlaybackSnapshot("profile", "grant", 7, PlaybackPreferences(JsonPrimitive(2)))

    private fun PlaybackEditor.changeTiming(): PlaybackDraft {
        val draft = checkNotNull(state.value.draft)
        val changed = draft.copy(choice = draft.choice.copy(timing = "on-rep"))
        edit(draft, changed)
        return changed
    }

    @Test fun mutedSampleNeverStartsAndLowVolumesAreNotRaised() {
        val played = mutableListOf<Int>()
        for (volume in listOf(0, 1, 49, 50, 92)) {
            assertNull(voiceSampleError(volume) { played.add(it) })
        }
        assertEquals(listOf(1, 49, 50, 92), played)
        assertEquals("试听口令暂时无法完整播放。", voiceSampleError(49) { false })
        assertEquals("试听口令暂时无法完整播放。", voiceSampleError(49) { error("unavailable") })
    }

    @Test fun oldCountsAndAbsentValuesSurviveOtherEdits() {
        for (lead in listOf(null, 0, 2, 3, 10, 11, 60).map { it?.let(::JsonPrimitive) } + PlaybackPreferences.ALL) {
            val old = PlaybackPreferences(lead)
            val draft = PlaybackDraft(initial.copy(values = old))
            assertFalse(draft.canSave)
            assertEquals(PlaybackPreferences(timing = "on-rep"), draft.copy(choice = old.copy(timing = "on-rep")).changes)
            assertEquals(PlaybackPreferences(after = "quiet"), draft.copy(choice = old.copy(after = "quiet")).changes)
            if (lead != PlaybackPreferences.ALL) assertEquals(draft, draft.toggleAll(true).toggleAll(false))
            else {
                val off = draft.toggleAll(false)
                assertFalse(off.canSave)
                assertEquals(draft, off.toggleAll(true))
                for (value in 0..10) assertEquals(JsonPrimitive(value), off.chooseCount(value).changes.lead)
                assertThrows(IllegalArgumentException::class.java) { off.chooseCount(11) }
            }
        }
    }

    @Test fun finiteCountsCanChangeWithoutSavingAllFirst() {
        for (lead in listOf(null, 0, 2, 5, 10, 11, 60)) {
            val original = PlaybackPreferences(lead?.let(::JsonPrimitive), "pluck", "on-up")
            val draft = PlaybackDraft(initial.copy(values = original))
            val selected = draft.chooseCount(5)
            assertEquals(lead != 5, selected.canSave)
            if (selected.canSave) assertEquals(PlaybackPreferences(lead = JsonPrimitive(5)), selected.changes)
            assertEquals(draft, selected.toggleAll(true).toggleAll(false))
            assertThrows(IllegalArgumentException::class.java) { draft.chooseCount(11) }
        }
    }

    @Test fun onlyOneSaveThenFailedCourseRefreshKeepsTheReceipt() = runTest {
        var writes = 0
        val reply = CompletableDeferred<Unit>()
        val editor = PlaybackEditor(initial.id, this, { true }, { initial }, { base, changes ->
            writes++
            reply.await()
            SavedPlayback(base.copy(version = 8, values = base.values.applying(changes)))
        }, { throw IOException() }, {})
        editor.reload()
        runCurrent()
        editor.save(editor.state.value.draft!!)
        assertEquals(0, writes)
        val draft = editor.changeTiming()
        editor.save(draft)
        editor.save(draft)
        runCurrent()
        assertEquals(1, writes)
        assertTrue(editor.state.value.busy)
        reply.complete(Unit)
        runCurrent()
        assertFalse(editor.state.value.busy)
        assertTrue(editor.state.value.message.contains("已保存"))
        assertTrue(editor.state.value.message.contains("刷新"))
        assertEquals(8, editor.state.value.draft!!.base.version)
        assertFalse(editor.state.value.draft!!.canSave)
        editor.save(draft)
        runCurrent()
        assertEquals(1, writes)
    }

    @Test fun acknowledgedSaveKeepsReceiptOnProxyFailureButNeverLeaksARevokedDraft() = runTest {
        for ((status, code) in listOf(401 to "PROXY", 403 to "PROXY", 404 to "PROXY",
            401 to "SESSION_EXPIRED", 403 to "FORBIDDEN", 404 to "PROFILE_NOT_FOUND",
            409 to "GRANT_CHANGED", 409 to "CONSENT_WITHDRAWN")) {
            var writes = 0
            var snapshot = initial
            val editor = PlaybackEditor(initial.id, this, { true }, { snapshot }, { base, changes ->
                writes++
                snapshot = base.copy(version = 8, values = base.values.applying(changes))
                SavedPlayback(snapshot)
            }, { throw ApiHttpException(status, code, "test") }, {})
            editor.reload()
            runCurrent()
            val draft = editor.changeTiming()
            editor.save(draft)
            runCurrent()
            val view = editor.state.value
            assertEquals(code == "PROXY", view.message.contains("已保存"))
            assertTrue(view.message.contains("「今天」点「刷新」"))
            assertNull(view.draft)
            assertTrue(view.needsRead)
            editor.save(draft)
            if (code == "PROXY") {
                editor.reload()
                runCurrent()
                assertEquals(snapshot, editor.state.value.draft!!.base)
                assertFalse(editor.state.value.draft!!.canSave)
            }
            runCurrent()
            assertEquals(1, writes)
        }
    }

    @Test fun conflictOnlyResubmitsTheChangedFieldsAfterANewUserAction() = runTest {
        var current = initial
        val writes = mutableListOf<Pair<Int, PlaybackPreferences>>()
        val editor = PlaybackEditor(initial.id, this, { true }, { current }, { base, changes ->
            writes.add(base.version to changes)
            if (writes.size == 1) throw ApiHttpException(409, "VERSION_CONFLICT", "档案变化")
            SavedPlayback(base.copy(version = 12, values = base.values.applying(changes)))
        }, {}, {})
        editor.reload()
        runCurrent()
        val draft = editor.changeTiming()
        current = initial.copy(version = 11, values = PlaybackPreferences(JsonPrimitive(60), "quiet"))
        editor.save(draft)
        runCurrent()
        assertTrue(editor.state.value.compare)
        val review = editor.state.value.draft!!
        assertEquals(current, review.base)
        assertEquals(JsonPrimitive(60), review.choice.lead)
        assertEquals("quiet", review.choice.after)
        editor.save(draft)
        runCurrent()
        assertEquals(1, writes.size)
        editor.save(review)
        runCurrent()
        assertEquals(listOf(7, 11), writes.map { it.first })
        assertTrue(writes.all { it.second == PlaybackPreferences(timing = "on-rep") })
    }

    @Test fun interruptedReplyRequiresReadAndNeverInfersWhoSavedIt() = runTest {
        var reads = 0
        var writes = 0
        val editor = PlaybackEditor(initial.id, this, { true }, {
            when (++reads) {
                1 -> initial
                2 -> throw IOException()
                else -> initial.copy(version = 8, values = initial.values.copy(timing = "on-rep"))
            }
        }, { _, _ -> writes++; throw IOException() }, {}, {})
        editor.reload()
        runCurrent()
        val draft = editor.changeTiming()
        editor.save(draft)
        runCurrent()
        assertTrue(editor.state.value.needsRead)
        editor.save(draft)
        editor.reload()
        editor.reload()
        runCurrent()
        assertEquals(1, writes)
        assertEquals(3, reads)
        assertEquals("当前设置已一致。", editor.state.value.message)
        assertFalse(editor.state.value.draft!!.canSave)
    }

    @Test fun oldPageCannotPublishItsReceiptOrApplyAnotherProfilesDraft() = runTest {
        var same = true
        val reply = CompletableDeferred<Unit>()
        var writes = 0
        var refreshes = 0
        val editor = PlaybackEditor(initial.id, this, { same }, { initial }, { base, changes ->
            writes++
            reply.await()
            SavedPlayback(base.copy(version = 8, values = base.values.applying(changes)))
        }, { refreshes++ }, {})
        editor.reload()
        runCurrent()
        val draft = editor.changeTiming()
        editor.save(draft.copy(base = initial.copy(grantId = "other")))
        runCurrent()
        assertEquals(0, writes)
        editor.save(draft)
        runCurrent()
        same = false
        reply.complete(Unit)
        runCurrent()
        assertEquals(1, writes)
        assertEquals(0, refreshes)
        assertFalse(editor.state.value.message.contains("已保存"))
    }

    @Test fun deniedPlaybackDoesNotRetryOrExposeTheOldDraft() = runTest {
        val editor = PlaybackEditor(initial.id, this, { true }, { initial }, { _, _ ->
            throw ApiHttpException(409, "GRANT_CHANGED", "")
        }, {}, {})
        editor.reload()
        runCurrent()
        editor.save(editor.changeTiming())
        runCurrent()
        assertNull(editor.state.value.draft)
        assertTrue(editor.state.value.needsRead)
        assertFalse(editor.state.value.message.contains("已保存"))
    }

    @Test fun failedLocalCacheDoesNotUndoTheReceiptOrAllowAnotherWrite() = runTest {
        var writes = 0
        val editor = PlaybackEditor(initial.id, this, { true }, { initial }, { base, changes ->
            writes++
            SavedPlayback(base.copy(version = 8, values = base.values.applying(changes)), cached = false)
        }, { error("不对失配缓存继续取课") }, {})
        editor.reload()
        runCurrent()
        val draft = editor.changeTiming()
        editor.save(draft)
        runCurrent()
        assertTrue(editor.state.value.message.contains("已保存"))
        assertTrue(editor.state.value.needsRead)
        assertNull(editor.state.value.draft)
        editor.save(draft)
        runCurrent()
        assertEquals(1, writes)
    }

    @Test fun recheckAtStartIgnoresOrderingButDetectsChangedOrMissingPreferences() {
        val expected = """{"breathLead":0,"countTiming":"on-rep"}"""
        assertTrue(samePlayback(expected, """{"countTiming":"on-rep","breathLead":0}"""))
        assertTrue(samePlayback(null, "{}"))
        assertFalse(samePlayback(expected, null))
        assertFalse(samePlayback(expected, """{"breathLead":0,"countTiming":"on-up"}"""))
        assertFalse(samePlayback(expected, "bad"))
    }

    @Test fun stalePrecomputationIsNotUsedAfterChangingDeviceMode() {
        val ordinary = CourseDto()
        val cached = PlaybackSettingsDto(breathLead = JsonPrimitive(2), countTiming = "on-up")
        val current = PlaybackPreferences(JsonPrimitive(2), "pluck", "on-rep")
        assertFalse(cached.matchesPlayback(ordinary, current.wire.toString()))
        assertTrue(cached.copy(countTiming = "on-rep").matchesPlayback(ordinary, current.wire.toString()))
        val quiet = PlaybackPreferences(JsonPrimitive(2), "quiet").wire.toString()
        assertFalse(cached.matchesPlayback(ordinary, quiet))
        assertTrue(cached.matchesPlayback(ordinary.copy(coaching = CoachingDto(floor = "pluck")), quiet))
        val training = ordinary.copy(coaching = CoachingDto(training = true, prefs = PlaybackPreferences(PlaybackPreferences.ALL, "pluck").wire))
        val full = cached.copy(breathLead = PlaybackPreferences.ALL)
        assertTrue(full.matchesPlayback(training, quiet))
        assertFalse(full.matchesPlayback(training, current.wire.toString()))
        assertFalse(full.matchesPlayback(ordinary, """{"breathLead":0}"""))
        assertFalse(full.matchesPlayback(ordinary, "malformed"))
    }
}
