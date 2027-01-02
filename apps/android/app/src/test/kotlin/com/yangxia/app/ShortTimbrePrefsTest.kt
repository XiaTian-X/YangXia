package com.yangxia.app

import com.yangxia.app.storage.DevicePrefs
import org.junit.Assert.assertEquals
import org.junit.Test

class ShortTimbrePrefsTest {
    @Test fun onlyKnownShortVoicesAreKeptAndOldPreferencesUseFemale() {
        assertEquals("female", DevicePrefs().shortTimbre)
        assertEquals("male", DevicePrefs.shortTimbreOrDefault("male"))
        for (name in listOf("female", null, "", "unknown", "Male", "male/other", "female-v1")) {
            assertEquals("female", DevicePrefs.shortTimbreOrDefault(name))
        }
    }
}
