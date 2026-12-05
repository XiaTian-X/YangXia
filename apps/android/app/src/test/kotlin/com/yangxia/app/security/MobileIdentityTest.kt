package com.yangxia.app.security

import org.junit.Assert.*
import com.yangxia.app.data.PendingWithdrawal
import com.yangxia.app.ui.screens.parsePairScan
import org.junit.Test

class MobileIdentityTest {
    private val login = AuthCredentials("https://home", "first", "mobile_account", null, null, "Alice",
        MobileIdentity("installation", "person"), mapOf("p" to "grant-1"))

    @Test fun sameIdentitySurvivesAddressAliasCaseAndSessionRenewal() {
        val again = login.copy(serverUrl = "https://other", token = "second", username = "alice")
        assertEquals(login.ownerOrNull("p"), again.ownerOrNull("p"))
        assertNotEquals(login.legacyOwner(), again.legacyOwner())
        assertNull(login.ownerOrNull("unknown"))
    }

    @Test fun repliesRequireTheSameSessionAndProfileGrantOnly() {
        val more = login.copy(grants = login.grants + ("q" to "another"))
        assertTrue(more.sameAccess(login, "p"))
        assertTrue(login.sameAccess(more, "p"))
        assertFalse(login.sameAccess(more, "q"))
        assertFalse(login.sameAccess(login, "unknown"))
        assertFalse(login.copy(token = "renewed").sameAccess(login, "p"))
        assertFalse(login.copy(serverUrl = "https://other").sameAccess(login, "p"))
        assertFalse(login.copy(identity = MobileIdentity("other", "person")).sameAccess(login, "p"))
        assertFalse(login.copy(grants = mapOf("p" to "replaced")).sameAccess(login, "p"))
    }

    @Test fun serverPrincipalGrantAndBindingAreSeparate() {
        val first = login.ownerOrNull("p")!!
        val another = login.copy(identity = MobileIdentity("other", "person")).ownerOrNull("p")!!
        assertNotEquals(first, another)
        assertFalse(sameOrUnknownInstance(first, another))
        assertTrue(sameOrUnknownInstance(first, login.legacyOwner()))
        assertTrue(sameOrUnknownInstance(first, ""))
        assertNotEquals(first, login.copy(identity = MobileIdentity("installation", "new")).ownerOrNull("p"))
        assertNotEquals(first, login.copy(grants = mapOf("p" to "grant-2")).ownerOrNull("p"))
        val paired = login.copy(sessionKind = "mobile_bound", boundProfileId = "p")
        assertNull(paired.ownerOrNull("p"))
        val valid = paired.copy(identity = MobileIdentity("installation", "p"))
        assertNotNull(valid.ownerOrNull("p"))
        assertNotEquals(valid.ownerOrNull("p"), valid.copy(sessionKind = "mobile_account", boundProfileId = null).ownerOrNull("p"))
    }

    @Test fun withdrawalConfirmationFollowsOnlyTheOriginalSessionProfileAndGrant() {
        val both = login.copy(grants = login.grants + ("q" to "grant-1"))
        val confirmed = PendingWithdrawal(both, "p", setOf("session"), setOf("event"))
        assertTrue(confirmed.matches(login, "p"))
        assertTrue(confirmed.matches(both.copy(grants = both.grants + ("r" to "new")), "p"))
        assertFalse(confirmed.matches(both, "q"))
        assertFalse(confirmed.matches(login.copy(token = "new"), "p"))
        assertFalse(confirmed.matches(login.copy(identity = MobileIdentity("installation", "other")), "p"))
        assertFalse(confirmed.matches(login.copy(grants = mapOf("p" to "new")), "p"))
        assertFalse(confirmed.matches(login.copy(grants = emptyMap()), "p"))
    }

    @Test fun incompleteQrCannotReusePreviousCodeOrSilentlySelectAnAddress() {
        val code = "a".repeat(32)
        assertNull(parsePairScan("""{"type":"yangxia_pair","serverUrl":"https://other"}"""))
        assertNull(parsePairScan("""{"type":"other","code":"$code"}"""))
        assertEquals(null to code, parsePairScan(code))
        assertEquals("https://home" to code, parsePairScan("""{"type":"yangxia_pair","serverUrl":"https://home","code":"$code"}"""))
    }

    @Test fun partialOrAmbiguousIdentityCannotOwnRecords() {
        assertNull(login.copy(identity = null).ownerOrNull("p"))
        assertNull(login.copy(grants = mapOf("p" to "bad|grant")).ownerOrNull("p"))
        assertTrue(runCatching { MobileIdentity("a|b", "c") }.isFailure)
        assertTrue(runCatching { MobileIdentity("a", "") }.isFailure)
    }
}
