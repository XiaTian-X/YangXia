package com.yangxia.app

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.shortVoiceLibrary
import com.yangxia.app.data.activateShortContentScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 在隔离包播放两次倒数。通过播放头验证真实音轨，不能作为用户的听辨记录。 */
@RunWith(AndroidJUnit4::class)
class DualShortVoicePlaybackDeviceTest {
    @Test fun verifyBothEmbeddedSamples() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        assumeTrue(context.packageName != "com.yangxia.app" &&
            InstrumentationRegistry.getArguments().getString("expectDualShortVoices") == "true")
        activateShortContentScope(context, null)
        val library = shortVoiceLibrary(context)
        assertTrue(library.available)
        val female = library.select("female").clips
        val male = library.select("male").clips
        assertEquals(92, female.size)
        assertEquals(female.keys, male.keys)
        assertFalse(female.getValue("tok:3").contentEquals(male.getValue("tok:3")))
        AndroidAudioEngine(context, enableTts = false).use { engine ->
            for (id in listOf("female", "male")) {
                assertTrue(engine.selectShortVoice(id))
                assertEquals(92, engine.loadedClipCount)
                assertTrue(engine.speakOfflineTokens(listOf("3", "2", "1", "开始"), 60, 50))
                runBlocking {
                    withTimeout(4000) {
                        while ((engine.shortVoiceFrames() ?: 0) < 1000) delay(12)
                        while (engine.shortVoiceFrames() != null) delay(25)
                    }
                }
            }
            assertFalse(engine.selectShortVoice("missing"))
            assertEquals(43, engine.loadedClipCount)
        }
    }
}
