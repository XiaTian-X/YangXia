package com.yangxia.app.ui

import com.yangxia.app.ui.screens.parsePairScan
import org.junit.Assert.*
import org.junit.Test

class ConnectionFormTest {
    private val code = "a".repeat(32)
    private val scan = """{"type":"yangxia_pair","serverUrl":"HTTPS://Home:443/app/","code":"$code"}"""

    @Test fun fullCodeIsDeliveredOnceAndChangingAddressDiscardsIt() {
        val form = ConnectionForm()
        assertTrue(form.begin())
        assertFalse(form.begin())
        assertEquals("https://home/app", form.finish(scan, active = true))
        assertEquals(code, form.code)
        assertNull(form.finish(scan, active = true))
        form.editAddress("https://other")
        assertTrue(form.code.isEmpty())
    }

    @Test fun rawCodeNeedsManualSubmissionAndCancellationForgetsEarlierInput() {
        val form = ConnectionForm()
        form.reset("http://home")
        assertTrue(form.begin())
        assertNull(form.finish(code, active = true))
        assertEquals("http://home", form.address)
        assertEquals(code, form.code)
        assertTrue(form.begin())
        assertNull(form.finish(null, active = true))
        assertTrue(form.code.isEmpty())
        assertTrue(form.problem.isEmpty())
    }

    @Test fun codeWithoutAnAddressSurvivesTypingUntilTheAddressIsConfirmed() {
        val form = ConnectionForm()
        for (scanned in listOf(true, false)) {
            form.reset()
            if (scanned) {
                assertTrue(form.begin())
                assertNull(form.finish(code, active = true))
            } else form.editCode(code)
            for (char in "https://home") form.editAddress(form.address + char)
            assertEquals(code, form.code)
            form.bindCodeToAddress()
            form.editAddress("https://other")
            assertTrue(form.code.isEmpty())
        }
    }

    @Test fun losingTheOriginalPageOrChangingTabsInvalidatesThePendingResult() {
        val form = ConnectionForm()
        for (action in listOf<() -> Unit>(
            { form.selectMode(false); form.selectMode(true) },
            { form.reset("https://other") },
            { form.editAddress("https://third") },
        )) {
            assertTrue(form.begin())
            action()
            assertFalse(form.begin())
            assertNull(form.finish(scan, active = true))
            assertTrue(form.code.isEmpty())
        }
        assertTrue(form.begin())
        assertNull(form.finish(scan, active = false))
        assertTrue(form.code.isEmpty())
    }

    @Test fun malformedAddressNeverFallsBackToCodeOnly() {
        val form = ConnectionForm()
        form.reset("https://old")
        for (bad in listOf("null", "false", "123", "\"\"", "\"ftp://home\"", "\"http://u@home\"", "\"http://home?key=hidden\"")) {
            val raw = """{"type":"yangxia_pair","serverUrl":$bad,"code":"$code"}"""
            assertNull(parsePairScan(raw))
            form.editCode(code)
            assertTrue(form.begin())
            assertNull(form.finish(raw, active = true))
            assertEquals("https://old", form.address)
            assertTrue(form.code.isEmpty())
            assertTrue(form.problem.isNotBlank())
        }
    }
}
