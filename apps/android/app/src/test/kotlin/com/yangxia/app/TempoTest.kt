package com.yangxia.app

import com.yangxia.app.player.DeliveryEnvelopeDto
import com.yangxia.app.player.CourseItemDto
import com.yangxia.app.player.LiveViewMath
import com.yangxia.app.player.TempoDto
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test

class TempoTest {
    @Test fun deliveryRetainsHalfSecondsAndShowsBothPausesInOrder() {
        val raw = """{"course":{"blocks":[{"items":[
          {"reps":10,"tempo":{"start":"up","up":1,"down":2,"top":0.5}},
          {"reps":8,"tempo":{"start":"down","up":1.5,"down":2.5,"top":1,"bottom":0.5}}
        ]}]}}"""
        val envelope = Json.decodeFromString<DeliveryEnvelopeDto>(raw)
        assertEquals(envelope, Json.decodeFromString<DeliveryEnvelopeDto>(Json.encodeToString(envelope)))
        val (a,b) = envelope.course.allItems()
        assertEquals("0.5 秒", LiveViewMath.tempoSeconds(a, "top"))
        assertEquals("", LiveViewMath.tempoSeconds(a, "bottom"))
        assertEquals("10 次 · 起 1 秒、停 0.5 秒、下 2 秒", LiveViewMath.tempoText(a))
        assertEquals("8 次 · 下 2.5 秒、停 0.5 秒、起 1.5 秒、停 1 秒", LiveViewMath.tempoText(b))
    }

    @Test fun restPreviewKeepsPerSideAndDoesNotDoubleAlternatingCounts() {
        val reps = CourseItemDto(reps = 8, perSide = true, tempo = TempoDto("up", 2.5, 1.5, top = 1.0, bottom = 0.5))
        assertEquals("每侧 8 次 · 起 1.5 秒、停 1 秒、下 2.5 秒、停 0.5 秒", LiveViewMath.tempoText(reps))
        val timed = CourseItemDto(mode = "timed", perSide = true, duration = 6)
        assertEquals("每侧 6 秒", LiveViewMath.tempoText(timed))
        val alternating = CourseItemDto(mode = "alternating", reps = 12, tempo = TempoDto("up", 2.0, 2.0))
        assertEquals("交替每侧 12 次 · 伸 2 秒、收 2 秒", LiveViewMath.tempoText(alternating))
    }

    @Test fun tempoUsesCourseBoundsAndHalfSecondSteps() {
        for (raw in listOf("""{"up":1,"down":2}""", """{"start":"up","up":1}""", """{"start":"down","down":2}""")) {
            assertThrows(SerializationException::class.java) { Json.decodeFromString<TempoDto>(raw) }
        }
        TempoDto(up = 0.5, down = 10.0, bottom = 0.0)
        assertThrows(IllegalArgumentException::class.java) { TempoDto(up = 0.0) }
        assertThrows(IllegalArgumentException::class.java) { TempoDto(down = 10.5) }
        assertThrows(IllegalArgumentException::class.java) { TempoDto(top = 0.25) }
        assertThrows(IllegalArgumentException::class.java) { TempoDto(bottom = -0.5) }
    }
}
