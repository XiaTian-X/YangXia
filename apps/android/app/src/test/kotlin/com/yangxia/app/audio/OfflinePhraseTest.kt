package com.yangxia.app.audio

import org.junit.Assert.*
import org.junit.Test

class OfflinePhraseTest {
    private val words = listOf("3", "2", "1", "开始")
    private val clips = words.mapIndexed { n, token ->
        "tok:$token" to shortArrayOf((n + 1).toShort())
    }.toMap()

    @Test fun missingFirstMiddleOrLastPieceCannotChangeACountdown() {
        for (key in clips.keys) {
            for (broken in listOf(clips - key, clips + (key to shortArrayOf()), clips + (key to ShortArray(8)))) {
                assertNull(OfflinePhrase.prepare(broken, words, 22050, 60, 50))
            }
        }
        assertNull(OfflinePhrase.prepare(clips, emptyList(), 22050, 60, 50))
        assertNull(OfflinePhrase.prepare(clips, listOf("1", "吸"), 22050, 60, 50))
        assertNull(OfflinePhrase.prepare(clips, listOf("1", "全部完成"), 22050, 60, 50))
    }

    @Test fun volumeIsNeverRaisedAndWholePhraseKeepsItsOrder() {
        assertNull(OfflinePhrase.prepare(clips, words, 22050, 60, 0))
        for (volume in listOf(1, 49, 50, 92, 100)) {
            val phrase = checkNotNull(OfflinePhrase.prepare(clips, words, 22050, 60, volume))
            assertEquals(volume / 100f, phrase.gain, 0f)
            assertArrayEquals(shortArrayOf(1, 2, 3, 4), phrase.pcm)
            assertEquals(22050, phrase.rate)
        }
    }
}
