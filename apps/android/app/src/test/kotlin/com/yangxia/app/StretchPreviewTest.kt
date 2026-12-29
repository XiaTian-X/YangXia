package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.ui.screens.originalSteps
import com.yangxia.app.ui.screens.stretchChapters
import com.yangxia.app.ui.screens.stretchTime
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class StretchPreviewTest {
    private val product = "18-39岁-居家版"
    private val spec = File("../../../contracts/fixtures/data/rules.json").readText().let {
        val raw = dayJson.parseToJsonElement(it).jsonObject.getValue("readiness").jsonObject
            .getValue("byProduct").jsonObject.getValue(product)
        dayJson.decodeFromJsonElement(Readiness.serializer(), raw).copy(version = 1, week = 2)
    }

    @Test fun previewReadsOneOriginalPerStepAndKeepsBothChildPoseReferences() {
        val rest = spec.stretches.getValue("rest")
        val chapters = stretchChapters(product, spec, rest, "rest")
        val groups = chapters.map { it.originalSteps(rest.ordered()) }
        assertEquals(listOf(5, 4, 1), groups.map { it.size })
        assertEquals(rest.steps, groups.flatten())
        assertEquals("婴儿式", groups[1].last().name)
        assertEquals("猫牛式和婴儿式", groups[2].single().name)
        assertEquals("12 分钟", stretchTime(chapters.sumOf { it.seconds }))
        assertEquals(listOf("5 分钟", "3 分钟", "4 分钟"), chapters.map { stretchTime(it.seconds) })
        assertTrue(groups[0].all { it.perSide && it.seconds == 30 })
    }

    @Test fun originalAftercareKeepsItsOwnClosingStepAndDurations() {
        val sequence = spec.stretches.getValue("A")
        val chapters = stretchChapters(product, spec, sequence, "A")
        assertEquals(listOf("3 分钟 20 秒", "50 秒"), chapters.map { stretchTime(it.seconds) })
        assertEquals("4 分钟 10 秒", stretchTime(chapters.sumOf { it.seconds }))
        val original = chapters.flatMap { it.originalSteps(sequence.ordered()) }
        assertEquals(sequence.steps, original)
        assertTrue(original.take(5).all { it.perSide && it.seconds == 20 })
        assertEquals("收尾深呼吸", original.last().name)
        assertTrue(stretchChapters(product, spec, sequence, "rest").isEmpty())
    }
}
