package com.yangxia.app

import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.yangxia.app.audio.AndroidAudioEngine
import com.yangxia.app.audio.OnlineShortPlayback
import com.yangxia.app.audio.ShortVoiceBank
import com.yangxia.app.audio.checkedShortAudio
import com.yangxia.app.audio.shortVoiceLibrary
import com.yangxia.app.audio.hasPlayableBundledShort
import com.yangxia.app.audio.playableBundledTimbre
import com.yangxia.app.data.VoiceScope
import com.yangxia.app.data.activateShortContentScope
import com.yangxia.app.data.stopShortContents
import com.yangxia.app.data.voiceHash
import java.util.UUID
import org.junit.After
import org.junit.Before
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 只在隔离测试包上复用原合成短音，不下载、不读取档案、不改系统音量。 */
@RunWith(AndroidJUnit4::class)
class OnlineShortPlaybackDeviceTest {
    private val ctx get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val countdown = listOf("3", "2", "1", "开始")

    @Before fun isolatedApp() {
        assumeTrue(ctx.packageName != "com.yangxia.app")
        activateShortContentScope(ctx, null)
    }

    @After fun blankApp() {
        if (ctx.packageName != "com.yangxia.app") activateShortContentScope(ctx, null)
    }

    private fun freshScope(): VoiceScope {
        val token = UUID.randomUUID().toString()
        return VoiceScope("test", voiceHash(token.toByteArray()), voiceHash("scope-$token".toByteArray()))
    }

    private fun waitForPlayback(engine: AndroidAudioEngine) {
        val end = SystemClock.elapsedRealtime() + 4000
        while ((engine.shortVoiceFrames() ?: 0) < 600 && SystemClock.elapsedRealtime() < end) SystemClock.sleep(10)
        val at = checkNotNull(engine.shortVoiceFrames())
        assertTrue("须在倒数前段停用", at in 600..10_000)
    }

    private fun awaitStopped(engine: AndroidAudioEngine) {
        val end = SystemClock.elapsedRealtime() + 400
        while (engine.shortVoiceFrames() != null && SystemClock.elapsedRealtime() < end) SystemClock.sleep(10)
        assertNull("人声须在下一拍前停止", engine.shortVoiceFrames())
    }

    private fun sample(allowed: AtomicBoolean): OnlineShortPlayback {
        assumeTrue(ctx.packageName != "com.yangxia.app")
        val baseline = shortVoiceLibrary(ctx).baseline
        val audio = checkedShortAudio(ShortVoiceBank(baseline.clips, timbre = "male", embedded = true), "male")
        return OnlineShortPlayback("test", audio, allowed::get)
    }

    @Test fun invalidatingAnAudibleSampleReleasesItAndDoesNotRestartOrReplay() {
        val valid = AtomicBoolean(true)
        val play = sample(valid)
        AndroidAudioEngine(ctx, enableTts = false).use { engine ->
            assertTrue(engine.selectOnlineShort(play))
            val failure = AtomicBoolean(false)
            assertTrue(engine.speakOfflineTokens(countdown, 60, 30) { failure.set(true) })
            waitForPlayback(engine)
            valid.set(false)
            val until = SystemClock.elapsedRealtime() + 400
            while (engine.shortVoiceFrames() != null && SystemClock.elapsedRealtime() < until) SystemClock.sleep(10)
            assertNull("不等下一拍才停止旧取件", engine.shortVoiceFrames())
            valid.set(true)
            assertNull(engine.activeOnlineShort())
            assertFalse(engine.selectOnlineShort(play))
            SystemClock.sleep(170)
            assertNull(engine.shortVoiceFrames())
            assertFalse(failure.get())
        }
    }

    @Test fun cancelledSampleNeverComesBackAndMutedSelectionDoesNotSpeak() {
        val valid = AtomicBoolean(true)
        val play = sample(valid)
        AndroidAudioEngine(ctx, enableTts = false).use { engine ->
            assertTrue(engine.selectOnlineShort(play))
            assertFalse(engine.speakOfflineTokens(countdown, 60, 0))
            val failure = AtomicBoolean(false)
            assertTrue(engine.speakOfflineTokens(countdown, 60, 20) { failure.set(true) })
            engine.stopAllPlayback()
            valid.set(false)
            assertNull(engine.activeOnlineShort())
            SystemClock.sleep(240)
            assertNull(engine.shortVoiceFrames())
            assertFalse(failure.get())
        }
    }

    @Test fun contentStopCutsCurrentAudioAndDeniesBothAliasesOfTheSameRoot() {
        val scope = freshScope()
        activateShortContentScope(ctx, scope)
        val male = sample(AtomicBoolean(true))
        val female = OnlineShortPlayback("female", checkedShortAudio(
            ShortVoiceBank(male.audio.bank.clips, timbre = "female", embedded = true), "female")) { true }
        val id = male.audio.contentId
        assertEquals(id, female.audio.contentId)
        AndroidAudioEngine(ctx, enableTts = false).use { engine ->
            assertTrue(engine.selectOnlineShort(male))
            assertTrue(engine.speakOfflineTokens(countdown, 60, 30))
            waitForPlayback(engine)
            stopShortContents(ctx, scope, setOf(id))
            awaitStopped(engine)
            assertFalse(engine.selectOnlineShort(female))
            assertTrue(male.allowed()) // 许可本身未撤回。
            engine.selectShortVoice(null)
            assertFalse(hasPlayableBundledShort(ctx, null))
            assertNull(engine.activeShort())
            assertFalse(engine.speakOfflineTokens(countdown, 60, 30))
            assertFalse(engine.speakSeparated(listOf("3"), listOf("本组完成"), 60, 30, 30, 0.6, 2.0, 0, null))
            val failed = AtomicBoolean(false)
            engine.speak("吸", listOf("吸"), 60, 20, true) { failed.set(true) }
            assertTrue(failed.get())
            SystemClock.sleep(120)
            assertNull(engine.shortVoiceFrames())
            activateShortContentScope(ctx, freshScope())
            assertFalse(engine.speakOfflineTokens(countdown, 60, 30))
            engine.selectShortVoice(null)
            assertTrue(engine.speakOfflineTokens(countdown, 60, 30))
            waitForPlayback(engine)
            activateShortContentScope(ctx, scope)
            awaitStopped(engine)
        }
    }

    @Test fun stoppedBundledVoiceStopsAudibleTrackAndNextBeatUsesUnrelatedRoot() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("expectDualShortVoices") == "true")
        val library = shortVoiceLibrary(ctx)
        val scope = freshScope()
        activateShortContentScope(ctx, scope)
        val male = checkNotNull(library.bundled("male"))
        val root = checkNotNull(library.rootAudio)
        assertNotEquals(male.contentId, root.contentId)
        AndroidAudioEngine(ctx, enableTts = false).use { engine ->
            assertTrue(engine.selectShortVoice("male"))
            assertTrue(engine.speakOfflineTokens(countdown, 60, 30))
            waitForPlayback(engine)
            stopShortContents(ctx, scope, setOf(male.contentId))
            awaitStopped(engine)
            assertNull(playableBundledTimbre(ctx, "male"))
            assertEquals("female", playableBundledTimbre(ctx, "female"))
            assertEquals(root.contentId, engine.activeShort()?.audio?.contentId)
            assertTrue(engine.speakOfflineTokens(countdown, 60, 30))
            waitForPlayback(engine)
            stopShortContents(ctx, scope, setOf(root.contentId))
            awaitStopped(engine)
            assertFalse(engine.speakOfflineTokens(countdown, 60, 30))
            assertTrue(engine.selectShortVoice("female"))
            assertTrue(engine.speakOfflineTokens(countdown, 60, 30))
            waitForPlayback(engine)
        }
    }
}
