package com.yangxia.app

import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import androidx.compose.ui.graphics.Color
import com.yangxia.app.ui.screens.figureInk
import com.yangxia.app.ui.screens.guideDrawing
import com.yangxia.app.ui.screens.verifiedGuideHold
import com.yangxia.app.ui.screens.hasGuideFigure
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

    @Test fun currentPositionAndStillRequireTheirOwnEvidence() {
        val steps = rest.ordered()
        val shown = steps.mapIndexedNotNull { i, position ->
            if (hasGuideFigure("rest", position.step.name, position.side, still = true)) i + 1 else null
        }
        assertEquals(listOf(11, 16), shown)
        for ((step, side) in steps) {
            assertEquals(side != 2, hasGuideFigure("rest", step.name, side))
            assertFalse(hasGuideFigure("rest", step.name, -1))
            assertFalse(hasGuideFigure("rest", step.name, 3))
        }
        assertSame(guideDrawing("rest", "猫牛式和婴儿式")?.panels?.last(),
            guideDrawing("cooldown", "婴儿式")?.panels?.first())
        assertEquals(0, guideDrawing("cooldown", "背阔肌", still = true)?.hold)
        assertFalse(hasGuideFigure("cooldown", "收尾深呼吸"))
        assertFalse(hasGuideFigure("rest", "猫牛式"))
        assertEquals(Color.White, figureInk(0xfff))
    }

    @Test fun previewsCannotAuthorizeAStandingOrTimedSubstitute() {
        val standing = checkNotNull(guideDrawing("standing", "站姿猫牛式")).panels.single()
        assertEquals(59, standing.frames)
        assertEquals(listOf("侧面", "斜前方"), standing.views)
        assertFalse(hasGuideFigure("standing", "站姿猫牛式", still = true))
        assertFalse(hasGuideFigure("standing", "站姿穿针"))
        assertFalse(hasGuideFigure("standing", "站姿弓步"))
        assertFalse(hasGuideFigure("standing", "猫牛式"))
        assertTrue(hasGuideFigure("warmup", "猫牛式"))
        assertTrue(hasGuideFigure("warmup", "肩绕环"))
        assertFalse(hasGuideFigure("warmup", "关节绕环"))
        val hands = checkNotNull(guideDrawing("cooldown", "手腕")).panels
        assertEquals(listOf("先让指尖朝前", "适应了：指尖朝向膝盖"), hands.map { it.name })
        assertTrue(hands.all { it.shapes.count { s -> s.kind == "polygon" } == 1 })
        assertFalse(hasGuideFigure("cooldown", "手腕", still = true))
        assertFalse(hasGuideFigure("rest", "手腕"))
        for (id in listOf("dead-bug", "shoulder-tap", "ytw", "世界最伟大的拉伸")) {
            val scope = if (id == "世界最伟大的拉伸") "warmup" else "preview"
            val art = checkNotNull(guideDrawing(scope, id)).panels.single()
            assertTrue(art.large)
            assertFalse(hasGuideFigure(scope, id, 1))
            assertFalse(hasGuideFigure(scope, id, still = true))
            assertFalse(hasGuideFigure("rest", id))
            val heads = art.shapes.filter { it.kind == "circle" && it.stroke != null }
            assertEquals(2, heads.size)
            for (f in 0 until art.frames) {
                assertTrue(art.at(heads.first().coords.first(), f) < 420f)
                assertTrue(art.at(heads.last().coords.first(), f) > 420f)
            }
            assertFalse(art.copy(tracks = listOf(floatArrayOf(Float.NaN))).valid())
        }
    }

    @Test fun inRangeButUnreviewedFramesAreNotHolds() {
        for (scope in listOf("rest", "cooldown")) for (name in listOf("背阔肌", "婴儿式")) {
            assertEquals(0, verifiedGuideHold(scope, name, 0))
            for (n in listOf(1, 23, 40, -1, null)) assertNull(verifiedGuideHold(scope, name, n))
        }
        assertNull(verifiedGuideHold("rest", "猫牛式和婴儿式", 0))
        assertNull(verifiedGuideHold("standing", "背阔肌", 0))
    }
}
