package com.yangxia.app

import com.yangxia.app.consent.ConsentItemDto
import com.yangxia.app.consent.ConsentStatusDto
import com.yangxia.app.day.EntryAction
import com.yangxia.app.day.EntryGuidance
import com.yangxia.app.network.MobileTodayResponse
import com.yangxia.app.security.AuthCredentials
import com.yangxia.app.security.MobileIdentity
import com.yangxia.app.ui.screens.entryBrowserUrl
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class EntryGuidanceTest {
    private val pid = "example"
    private val login = AuthCredentials("https://home.test", "synthetic", "mobile_account", null, null, "sample",
        MobileIdentity("site", "user"), mapOf(pid to "grant"))
    private val today = Json.decodeFromString<MobileTodayResponse>("""
        {"profile":{"id":"example","age":"a40","grantId":"grant","timezone":"Asia/Shanghai"},
         "entryAction":"history_locked","serverNow":"2026-12-14T15:59:59Z"}
    """)

    @Test fun browserLinkUsesOnlyNormalizedHttpsBaseAndAConstantRoute() {
        assertEquals("https://host/#/open", entryBrowserUrl(" HTTPS://HOST:443/ "))
        assertEquals("https://host:8443/Family/%E5%A4%8F/#/open", entryBrowserUrl("https://HOST:8443/Family/夏/"))
        assertEquals("https://[::1]:9000/House/#/open", entryBrowserUrl("https://[::1]:9000/House"))
        for (input in listOf(
            "", "host", "http://192.168.1.1", "http://localhost:3000/path", "https://a?token=x", "https://a/#/open",
            "https://u:p@a", "https://a:bad", "https://a/a//b", "https://a/%2e%2e/b", "https://a/%5cb", "https://a/%3fkey",
            "https://a/redirect\u202e", "file:///home", "intent://host", "yangxia://today",
        )) assertNull(input, entryBrowserUrl(input))
    }

    @Test fun neverGuessesFromMissingCoursesOrUnknownActions() {
        val noAction = Json.decodeFromString<MobileTodayResponse>("""{"profile":{"age":"a40","id":"example","grantId":"grant"}}""")
        assertNull(noAction.entryAction)
        for (response in listOf(
            today.copy(entryAction = null), today.copy(entryAction = "unknown"), today.copy(supported = false),
            today.copy(consentRequired = ConsentStatusDto(profileId = pid)),
            today.copy(consentSuggested = ConsentStatusDto(profileId = pid, items = listOf(ConsentItemDto(needsHealthUpdate = true)))),
            today.copy(profile = today.profile.copy(id = "another")), today.copy(profile = today.profile.copy(grantId = "expired")),
            today.copy(profile = today.profile.copy(age = "a13")), today.copy(profile = today.profile.copy(age = "a65")),
            today.copy(serverNow = null), today.copy(profile = today.profile.copy(timezone = "unavailable")),
        )) assertNull(EntryGuidance.from(response, login, pid, 10))
    }

    @Test fun noTransferAcrossProfilesAccountsInstancesGrantsOrMidnight() {
        val hint = checkNotNull(EntryGuidance.from(today, login, pid, 10))
        // 上海时间 23:59:59，过了完整一秒即过期。
        assertEquals(EntryAction.HISTORY_LOCKED, hint.forProfile(login, pid, 1009))
        assertNull(hint.forProfile(login, pid, 1010))
        assertNull(hint.forProfile(login.copy(grants = mapOf(pid to "other")), pid, 20))
        assertNull(hint.forProfile(login.copy(identity = MobileIdentity("site", "second")), pid, 20))
        assertNull(hint.forProfile(login.copy(identity = MobileIdentity("unknown", "user")), pid, 20))
        assertNull(hint.forProfile(login.copy(grants = mapOf("another" to "grant")), "another", 20))
        assertNull(hint.forProfile(null, pid, 20))
    }

    @Test fun boundPhonesAndReadOnlyUsersOnlySeeGeneralRoute() {
        val paired = login.copy(sessionKind = "mobile_bound", boundProfileId = pid, identity = MobileIdentity("site", pid))
        val hint = checkNotNull(EntryGuidance.from(today, paired, pid, 1))
        assertEquals(EntryAction.REVIEW_ON_WEB, hint.forProfile(paired, pid, 2))
        val generic = checkNotNull(EntryGuidance.from(today.copy(entryAction = "review_on_web"), login, pid, 1))
        assertEquals(EntryAction.REVIEW_ON_WEB, generic.forProfile(login, pid, 2))
    }
}
