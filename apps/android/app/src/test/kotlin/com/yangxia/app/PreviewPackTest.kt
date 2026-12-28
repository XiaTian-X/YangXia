package com.yangxia.app

import com.yangxia.app.service.*
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.security.MessageDigest
import java.util.Locale

class PreviewPackTest {
    private fun stamp(sec: Int) = String.format(Locale.ROOT, "00:%02d:%02d,000", sec / 60, sec % 60)
    private fun srt(track: PreviewTrack) = when (track) {
        PreviewTrack.JOURNAL -> listOf(1, 12, 23, 65, 115, 165)
        PreviewTrack.SCAN -> listOf(1, 11, 21, 32, 44) + (1..23).map { 40 + 20 * it }
        PreviewTrack.MORNING -> listOf(1, 11, 19, 26, 32, 39, 45) +
            (0..17).flatMap { listOf(50 + it * 10, 54 + it * 10) } + 231
        else -> error("No subtitles")
    }.mapIndexed { i, at ->
        val (seconds, text) = when {
            track != PreviewTrack.MORNING || at !in 50..229 -> 2 to "第${i + 1}句"
            at % 10 == 0 -> 4 to "［上行音］鼻吸气"
            else -> 6 to "［下行音］呼气"
        }
        "${i + 1}\n${stamp(at)} --> ${stamp(at + seconds)}\n$text"
    }.joinToString("\n\n")

    private val media = PreviewTrack.entries.associate { it.file to it.title }.toMutableMap().apply {
        for (track in PreviewTrack.entries.filterNot { it.blind }) put(track.title + ".srt", srt(track))
    }

    private fun manifest() = media.entries.joinToString("\n") { (name, contents) ->
        val hash = MessageDigest.getInstance("SHA-256").digest(contents.toByteArray()).joinToString("") { "%02x".format(it) }
        "$hash  $name"
    }

    private fun load(sums: String = manifest(), short: String? = null) = PreviewPack.load(
        { if (it == "SHA256SUMS") sums.byteInputStream() else media.getValue(it).byteInputStream() },
        { file -> if (short == file) 1 else PreviewTrack.entries.first { it.file == file }.length + 40L },
    )

    @Test fun completePackAndNaturalSilence() {
        val clips = load()
        assertTrue(clips.values.all { it.ready })
        val journal = clips.getValue(PreviewTrack.JOURNAL)
        assertEquals("留给你写", journal.subtitle(80_000))
        assertEquals("留给你写", journal.subtitle(114_999))
        assertEquals("第5句", journal.subtitle(115_000))
        val scan = clips.getValue(PreviewTrack.SCAN)
        assertEquals("", scan.subtitle(519_999))
        assertEquals("音乐渐弱", scan.subtitle(520_000))
        assertEquals("", scan.subtitle(600_000))
        val morning = clips.getValue(PreviewTrack.MORNING)
        assertEquals(36, morning.captions.count { it.start in 50_000 until 230_000 })
        assertEquals("［上行音］鼻吸气", morning.subtitle(50_000))
        assertEquals("［下行音］呼气", morning.subtitle(224_000))
        assertEquals("", morning.subtitle(230_000))
        assertEquals("", clips.getValue(PreviewTrack.A).subtitle(14_000))
    }

    @Test fun noWrongTrackOrFallbackAndOnlyVerifiedTextSurvives() {
        val sums = manifest()
        media.remove("睡前三行日记.mp3")
        media["睡前身体扫描.srt"] = "损坏"
        val partial = load(sums)
        assertFalse(partial.getValue(PreviewTrack.JOURNAL).ready)
        assertEquals(6, partial.getValue(PreviewTrack.JOURNAL).captions.size)
        assertTrue(partial.getValue(PreviewTrack.SCAN).captions.isEmpty())
        assertFalse(partial.getValue(PreviewTrack.SCAN).ready)
        assertTrue(partial.getValue(PreviewTrack.MORNING).ready)
        assertFalse(load(short = "晨间呼吸锚定.mp3").getValue(PreviewTrack.MORNING).ready)
    }

    @Test fun wrongOrAmbiguousManifestAndMalformedTimingFailClosed() {
        assertFalse(load("").values.any { it.ready })
        assertFalse(load(manifest() + "\n" + manifest().lineSequence().first()).values.any { it.ready })
        assertFalse(load(manifest().replace("试听甲", "../试听甲")).values.any { it.ready })
        media["睡前三行日记.srt"] = srt(PreviewTrack.JOURNAL).replace("00:01:55", "00:01:54")
        media["睡前身体扫描.srt"] = srt(PreviewTrack.SCAN).replace("00:08:22", "00:08:42")
        media["晨间呼吸锚定.srt"] = srt(PreviewTrack.MORNING).replaceFirst("下行音", "上行音")
        assertTrue(load().values.none { !it.track.blind && it.ready })
    }

    @Test fun bothBlindTracksMustBeAvailableAndDistinct() {
        fun unavailable(pack: Map<PreviewTrack, PreviewClip>) {
            assertTrue(pack.values.none { it.track.blind && it.ready })
            assertTrue(pack.getValue(PreviewTrack.MORNING).ready)
        }
        unavailable(load(short = "试听甲.mp3"))
        media["试听甲.mp3"] = media.getValue("试听乙.mp3")
        unavailable(load())
        media.remove("试听乙.mp3")
        unavailable(load())
    }

    @Test fun debugMaterialWhenSuppliedMatchesApprovedWindows() {
        val root = System.getProperty("previewAssets")?.let { File(it) } ?: return
        assertEquals(media.keys + "SHA256SUMS", root.list()?.toSet())
        val actual = PreviewPack.load(
            { File(root, it).inputStream() },
            { name -> PreviewTrack.entries.single { it.file == name }.length.toLong() },
        )
        // 真机测试另用平台读取实际编码时长。此处验证白名单、真实清单、音频摘要和逐句时间。
        actual.forEach { (track, clip) -> assertTrue(track.title, clip.ready) }
    }
}
