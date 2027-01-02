package com.yangxia.app.audio

import java.io.File
import java.io.FileNotFoundException
import org.junit.Assert.*
import org.junit.Test

class ShortContentSelectionTest {
    private val content = "a".repeat(64)
    private val other = "b".repeat(64)
    private val base = "c".repeat(64)
    private val stopped = mutableSetOf<String>()
    private var scope: String? = "one"
    private fun audio(id: String, tone: String? = null) =
        OnlineShortAudio(ShortVoiceBank(emptyMap(), timbre = tone, embedded = tone != null), id, SHORT_COMPAT_ID)
    private fun start(tone: String? = "male", root: OnlineShortAudio? = audio(base)) =
        ShortContentSelection(audio(content, tone), root, { scope }) { it !in stopped }
    private fun sample(id: String = content, allowed: () -> Boolean = { true }) =
        OnlineShortPlayback("reference", audio(id, "female"), allowed)

    @Test fun rootWithoutTimbreIsCheckedAgainstActualSamplesAndRetainsItsSystemPreference() {
        val reads = mutableListOf<String>()
        val library = ShortVoiceLibrary {
            reads.add(it)
            if (!it.startsWith("audio/") || it.count { char -> char == '/' } > 1) throw FileNotFoundException()
            File("src/main/assets", it).inputStream()
        }
        val root = requireNotNull(library.rootAudio)
        assertNull(root.bank.timbre)
        assertEquals("033f84fe912f70b165de11e6a78fa5b5001f0423aea5b7770b4b1caf5e3847e6", root.contentId)
        assertFalse(root.bank.useOffline(false, true, false))
        assertSame(root, library.localAudio(null))
        val count = reads.size
        assertSame(root, library.rootAudio)
        assertEquals(count, reads.size)
        val invalid = ShortVoiceLibrary { throw FileNotFoundException() }
        assertNull(invalid.rootAudio)
        assertNull(invalid.localAudio(null))
    }

    @Test fun changingTimbreOrPinDoesNotReviveStoppedContentAndRootMustAlsoPass() {
        stopped.add(content)
        for (tone in listOf("male", "female")) {
            val selection = start(tone)
            assertFalse(selection.bind(sample()))
            val safe = checkNotNull(selection.current())
            assertEquals(base, safe.audio.contentId)
            assertNull(safe.audio.bank.timbre)
            assertTrue(safe.audio.bank.useOffline(false, true, false))
            assertTrue(selection.retains(safe))
            assertNull(start(tone, null).current())
            assertNull(start(tone, audio(content)).current())
        }
        stopped.add(base)
        assertNull(start().current())
        assertNull(start(null).current())
    }

    @Test fun stoppedOnlineContentFallsDirectlyToRootEvenWhenLocalChoiceWasDifferent() {
        val selected = start()
        assertTrue(selected.bind(sample(other)))
        val queued = checkNotNull(selected.current())
        stopped.add(other)
        assertFalse(selected.retains(queued))
        assertEquals(base, selected.current()?.audio?.contentId)
        stopped.add(base)
        assertNull(selected.current())
        assertNull(selected.local())
    }

    @Test fun permissionOnlyWithdrawalKeepsUnrelatedPermissionAndTheIndependentBundledCopy() {
        var permitted = true
        val selected = start()
        assertTrue(selected.bind(sample { permitted }))
        val was = checkNotNull(selected.current())
        permitted = false
        assertFalse(selected.retains(was))
        val embedded = checkNotNull(selected.current())
        assertNull(embedded.source)
        assertEquals(content, embedded.audio.contentId)
        assertEquals("male", embedded.audio.bank.timbre)
        permitted = true
        assertSame(embedded, selected.current())
        assertTrue(selected.bind(sample()))
        assertNotNull(selected.current()?.source)
    }

    @Test fun inFlightBlockBeatsConcurrentLeaseFailureAndAnUnaffectedOnlineCopyCanStillPlay() {
        var permitted = true
        val selected = start()
        assertTrue(selected.bind(sample(other) { permitted }))
        val queued = checkNotNull(selected.current())
        stopped.add(content)
        assertTrue(selected.retains(queued))
        stopped.add(other)
        permitted = false
        assertFalse(selected.retains(queued))
        assertEquals(base, selected.current()?.audio?.contentId)
        assertFalse(selected.bind(sample()))
    }

    @Test fun aStopReceivedDuringTheLeaseCheckAlsoInvalidatesAPreparedLocalRetry() {
        val selected = start()
        val retry = checkNotNull(selected.local())
        var checking = false
        assertTrue(selected.bind(sample(other) {
            if (checking) stopped.add(other)
            true
        }))
        val online = checkNotNull(selected.current())
        checking = true
        assertFalse(selected.retains(retry))
        assertFalse(selected.retains(online))
        assertEquals(base, selected.current()?.audio?.contentId)
    }

    @Test fun queuedLocalSelectionAndTheStrictPairBecomeInvalidTogether() {
        val selected = start()
        val queued = checkNotNull(selected.current())
        val strict = NarrationChoice(true, null) { selected.current() === queued }
        val flexible = NarrationChoice(false, null) { selected.current() === queued }
        assertTrue(strict.allowTrack(true))
        stopped.add(content)
        assertFalse(strict.allowTrack(true))
        assertFalse(strict.allowSystem("explain"))
        assertTrue(strict.allowSystem("breathing"))
        assertTrue(flexible.allowTrack(true))
        assertFalse(flexible.allowTrack(false))
        assertFalse(selected.retains(queued))
        assertEquals(base, selected.current()?.audio?.contentId)
        assertFalse(strict.allowTrack(true))
        stopped.clear()
        assertFalse(selected.retains(queued))
    }

    @Test fun missingOrChangedScopeCannotBorrowANewLoginEvenIfItsFilterIsEmpty() {
        scope = null
        val cold = start()
        assertNull(cold.current())
        scope = "ready"
        assertNull(cold.current())
        assertFalse(cold.bind(sample()))
        val selected = start()
        val local = checkNotNull(selected.current())
        assertTrue(selected.bind(sample()))
        val online = checkNotNull(selected.current())
        scope = "other"
        assertFalse(selected.retains(online))
        assertFalse(selected.retains(local))
        assertNull(selected.current())
        scope = "ready"
        assertNull(selected.current())
        assertNotNull(start().current())
        assertNull(ShortContentSelection(audio(other), audio(base), { scope }) { error("不可核对") }.current())
    }
}
