package com.yangxia.app

import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import com.yangxia.app.ui.screens.recoveryDrawing
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File

class RecoveryFigureTest {
    private val rest by lazy {
        val product = File("../../../contracts/fixtures/data/rules.json").readText().let {
            dayJson.parseToJsonElement(it).jsonObject.getValue("readiness").jsonObject
                .getValue("byProduct").jsonObject.getValue("18-39岁-居家版")
        }
        dayJson.decodeFromJsonElement(Readiness.serializer(), product).stretches.getValue("rest")
    }

    @Test fun restUsesOnlyTheOriginalSeventeenPositions() {
        val positions = rest.ordered()
        assertEquals(17, positions.size)
        assertEquals(720, positions.sumOf { it.step.seconds!! })
        val names = positions.map { (step, side) ->
            val drawing = checkNotNull(recoveryDrawing(step.name, side))
            assertEquals(step.perSide, drawing.sided)
            assertEquals(side != 0, drawing.sided)
            assertTrue(drawing.valid())
            assertEquals(2, drawing.views.distinct().size)
            if (side == 2) assertSame(recoveryDrawing(step.name, 1), drawing)
            drawing.name
        }
        assertEquals(10, names.distinct().size)
        assertEquals("婴儿式", names[15])
        assertEquals("猫牛式", names.last())
        assertSame(recoveryDrawing("婴儿式", 0), recoveryDrawing(positions.last().step.name, 0, child = true))
        assertEquals(240, positions.last().step.seconds)
    }

    @Test fun noImageForSubstitutionWrongSideOrInactiveGuide() {
        for ((step, side) in rest.ordered()) {
            assertNull(recoveryDrawing(step.name, side, alternative = true))
            assertNull(recoveryDrawing(step.name, side, enabled = false))
            assertNull(recoveryDrawing(step.name, 3))
            assertNull(recoveryDrawing(step.name, -1))
            if (!step.perSide) assertNull(recoveryDrawing(step.name, 2))
        }
        assertNull(recoveryDrawing("猫牛式和婴儿式", 0, alternative = true, child = true))
        listOf("猫牛式", "穿针", "站姿弓步", "椅坐四字", "收尾深呼吸", "").forEach {
            assertNull(recoveryDrawing(it, 0))
        }
    }

    @Test fun completeCoordinateFramesAndSideExamples() {
        val four = checkNotNull(recoveryDrawing("臀肌 · 仰卧 4 字", 0))
        assertEquals(listOf("侧面", "俯视（从上往下看）"), four.views)
        assertTrue(four.hint.contains("右踝搭左膝") && four.hint.contains("左大腿后侧"))
        assertTrue(four.caption(2).contains("左踝搭右膝") && four.caption(2).contains("右大腿后侧"))
        val thread = checkNotNull(recoveryDrawing("胸椎旋转 · 穿针", 2))
        assertTrue(thread.hint.contains("左手支撑") && thread.hint.contains("右肩着地"))
        assertTrue(thread.caption(2).contains("右手支撑") && thread.caption(2).contains("左肩着地"))
        for (step in rest.steps) {
            val art = checkNotNull(recoveryDrawing(step.name, 0))
            for (shape in art.shapes) {
                for (track in shape.coords) for (f in 0 until art.frames) {
                    assertTrue(art.at(track, f) in 0f..420f)
                }
            }
            assertTrue(art.shapes.any { it.kind == "polyline" })
            assertTrue(art.tracks.any { it.size == art.frames })
        }
    }
}
