package com.yangxia.app

import com.yangxia.app.audio.ExplanationOutput
import com.yangxia.app.audio.RecordedExplanation
import com.yangxia.app.audio.RecordingWindow
import com.yangxia.app.data.PreparedVoice
import com.yangxia.app.data.VoiceScriptSpec
import com.yangxia.app.data.VoiceScriptWindowSpec
import com.yangxia.app.data.VoiceScripts
import com.yangxia.app.player.PlaybackSettingsDto
import com.yangxia.app.player.TimelineEventDto
import com.yangxia.app.service.prepareNarrationTracks
import com.yangxia.app.ui.screens.openingSourceNotice
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class VoicePackPlaybackTest {
    private fun script(seconds: Int) = VoiceScripts.T022_R1.copy(
        scriptId = "T09${seconds % 10}-r1", totalSeconds = seconds,
        windows = listOf(
            VoiceScriptWindowSpec(0, seconds - 2, 0, independent = true),
            VoiceScriptWindowSpec(seconds - 2, seconds - 1, 4, independent = true, isReminder = true),
        ),
    )

    @Test fun pcmSizeSentenceAndFocusUseTheSameSpecForShortAndLongTracks() {
        for (spec in listOf(script(35), script(52), VoiceScripts.T022_R1)) {
            val size = spec.totalSeconds * 44100 * 2
            assertThrows(IllegalArgumentException::class.java) { RecordingWindow(spec, size - 2) }
            assertThrows(IllegalArgumentException::class.java) { RecordingWindow(spec, size + 2) }
            val window = RecordingWindow(spec, size)
            val sentence = spec.independentSentences.last()
            assertEquals(0, window.startFrame(0))
            assertEquals(spec.totalSeconds * 1000L, window.remainingMillis(0, 0))
            assertEquals(sentence * 44100, window.startFrame(sentence))
            assertEquals((spec.totalSeconds - sentence) * 1000L - 500L, window.remainingMillis(sentence, 22050))
            for (bad in listOf(-1, 6, spec.tailStart, spec.totalSeconds)) {
                assertThrows(IllegalArgumentException::class.java) { window.startFrame(bad) }
            }
            assertThrows(IllegalArgumentException::class.java) { window.remainingMillis(sentence, size / 2) }
        }
    }

    @Test fun explicitTimbreNeverSilentlyBecomesAnotherTimbreAndOpeningExplainsSources() {
        assertEquals("warm-female", VoiceScripts.extractTimbre("warm-female", "warm-female-v2"))
        assertEquals("warm", VoiceScripts.extractTimbre(null, "warm-female-v2"))
        for (bad in listOf("", "null", "Warm", "../voice", " x ")) {
            assertNull(VoiceScripts.extractTimbre(bad, "warm-female-v2"))
        }
        val normal = PlaybackSettingsDto()
        assertTrue(openingSourceNotice(normal, false, false).contains("系统语音"))
        assertFalse(openingSourceNotice(normal, false, false).contains("自录"))
        assertTrue(openingSourceNotice(normal, false, true).contains("自录"))
        assertTrue(openingSourceNotice(normal, false, true, "male").contains("男声"))
        assertTrue(openingSourceNotice(normal, false, false, "female").contains("女声"))
        assertFalse(openingSourceNotice(normal, false, true, "female").contains("系统语音"))
        assertTrue(openingSourceNotice(normal, true, true, "male").contains("看文字"))
        for (forced in listOf(true, false)) {
            val settings = if (forced) normal else normal.copy(voiceEngine = "embedded")
            assertTrue(openingSourceNotice(settings, forced, true).contains("看文字"))
            assertFalse(openingSourceNotice(settings, forced, false).contains("系统语音"))
        }
    }

    private class Output : ExplanationOutput {
        var closes = 0
        override fun play(fromSecond: Int?, volume: Int) = true
        override fun playedFrames() = 0
        override fun pause() = true
        override fun stop() {}
        override fun close() { closes++ }
    }

    private val events = (0..3).map {
        TimelineEventDto(itemIndex = it, state = "explain", phaseGroup = "ex-$it-explain", narration = "例")
    }

    private fun voices(vararg ids: String) = ids.mapIndexed { i, id ->
        PreparedVoice("pin$i", events[i].phaseGroup, i, byteArrayOf(i.toByte()), id)
    }

    @Test fun middleFailureDoesNotDropEitherNeighbourAndOwnershipTransfersExactlyOnce() = runBlocking {
        val normal = VoiceScripts.DEFAULT_SCRIPT_ID
        val later = script(52)
        val outputs = List(4) { Output() }
        val accepted = mutableListOf<RecordedExplanation>()
        VoiceScripts.registerForTest(later).use {
            prepareNarrationTracks(events, null,
                { voices(normal, normal, later.scriptId, normal) }, { true },
                build = { pcm, spec ->
                    val i = pcm.first().toInt()
                    if (i == 1) error("合成建轨失败")
                    assertEquals(if (i == 2) 52 else 50, spec.totalSeconds)
                    outputs[i]
                },
                accept = { i, track -> i != 3 && accepted.add(track) },
            )
        }
        assertEquals(listOf("pin0", "pin2"), accepted.map { it.pin })
        assertEquals(listOf(0, 0, 0, 1), outputs.map { it.closes })
        accepted.forEach { it.close() }
        assertEquals(listOf(1, 0, 1, 1), outputs.map { it.closes })
    }

    @Test fun permissionLossAndLatePreparationCannotChangeTheRestoredSelection() = runBlocking {
        val normal = VoiceScripts.DEFAULT_SCRIPT_ID
        val output = Output()
        var valid = true
        prepareNarrationTracks(events, setOf("pin1"),
            { voices(normal, normal) }, { valid },
            build = { pcm, _ ->
                assertEquals(1, pcm.first().toInt())
                valid = false
                output
            },
            accept = { _, _ -> error("已撤回的轨不能交给播放器") },
        )
        assertEquals(1, output.closes)
    }

    @Test fun cancellationWhileReturningFromIoClosesAllStagedTracks() = runBlocking {
        val normal = VoiceScripts.DEFAULT_SCRIPT_ID
        val outputs = listOf(Output(), Output())
        val job = launch {
            prepareNarrationTracks(events, null,
                { voices(normal, normal) }, { true },
                build = { pcm, _ ->
                    if (pcm.first().toInt() == 1) cancel()
                    outputs[pcm.first().toInt()]
                },
                accept = { _, _ -> error("已退出，不能接管") },
            )
        }
        job.join()
        assertTrue(job.isCancelled)
        assertEquals(listOf(1, 1), outputs.map { it.closes })
    }
}
