package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.ui.screens.*
import java.io.File
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class GuideMotionTest {
    private val spec by lazy {
        val byProduct = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText())
            .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject
        dayJson.decodeFromJsonElement(Readiness.serializer(), byProduct.getValue(FRIDAY_PRODUCT)).copy(version = 1, week = 2)
    }
    private val rest get() = spec.stretches.getValue("rest")

    @Test fun originalAndTemporaryNeverBorrowEachOthersSlotOrAnotherProduct() {
        fun use(s: Readiness, key: String? = "rest", slot: String? = "published", product: String = FRIDAY_PRODUCT) =
            guideUse(product, s, rest, key, false, "stretch", slot)
        for (week in 1..4) {
            val s = spec.copy(week = week)
            assertEquals(GuideUse.REST, use(s))
            assertEquals(GuideUse.REST, use(s, null, null))
        }
        assertNull(use(spec, null))
        assertNull(use(spec, slot = null))
        assertNull(use(spec, product = "18-39岁-居家版-稳定期"))
        assertNull(use(spec.copy(week = null)))
        assertNull(use(spec.copy(version = 2)))
        assertNull(use(spec.copy(venue = "bw")))
        assertNull(use(spec.copy(age = "a40")))
        assertNull(guideUse(FRIDAY_PRODUCT, spec, rest, "rest", false))
        assertNull(guideUse(FRIDAY_PRODUCT, spec, rest, null, false, "walk"))
        val changed = rest.copy(notes = rest.notes.drop(1))
        assertNull(guideUse(FRIDAY_PRODUCT, spec.copy(stretches = mapOf("rest" to changed)),
            changed, null, false, "stretch"))
    }

    @Test fun verifyEntireOrderedGuidesIncludingNotesAndDose() {
        var after = 0
        for (day in listOf("A", "B", "C", "D")) {
            val cool = spec.stretches.getValue(day)
            val positions = cool.ordered()
            for ((index, position) in positions.withIndex()) {
                if (position.step.name in setOf("婴儿式", "收尾深呼吸"))
                    assertTrue(showStretchRiseNote(true, index, position))
            }
            after += positions.size
            assertEquals(day, GuideUse.COOLDOWN, guideUse(FRIDAY_PRODUCT, spec, cool, day, false))
            assertNull(guideUse(FRIDAY_PRODUCT, spec, cool, "B+C", false))
            val warm = spec.warmups.getValue(day)
            assertEquals(day, GuideUse.WARMUP.takeUnless { day == "D" }, guideUse(FRIDAY_PRODUCT, spec, warm, day, true))
            for (bad in listOf(
                cool.copy(steps = cool.steps.reversed()),
                cool.copy(steps = listOf(cool.steps.first().copy(seconds = 99)) + cool.steps.drop(1)),
                cool.copy(notes = cool.notes + "另有支撑条件"),
            )) assertNull(guideUse(FRIDAY_PRODUCT, spec.copy(stretches = mapOf(day to bad)), bad, day, false))
            assertNull(guideUse(FRIDAY_PRODUCT, spec, warm, day, false))
        }
        assertEquals(34, after)
    }

    @Test fun oppositeSideUsesCurrentTextAndNeverMirrorsTheDemonstrator() {
        val second = rest.ordered().filter { it.side == 2 }
        assertEquals(7, second.size)
        assertTrue(second[2].guideText(second[2].step.text).contains("左脚踝搭在右膝"))
        assertTrue(second.last().guideText(second.last().step.text).contains("左手从右手和身体之间穿过去"))
        for (p in second) assertEquals(GuideMedia.TEXT,
            guideMedia(GuideUse.REST, p, false, false, false) { _,_,_,_ -> error("第二侧不得猜图") })
        val shoulders = spec.stretches.getValue("B").ordered().filter { it.swapsGuideSide() }
        assertEquals(2, shoulders.size)
        for (p in shoulders) assertEquals("右手换左手", p.guideText("左手换右手"))
    }

    @Test fun runningShowsOnlyReviewedHoldsAndNeverShowsClosingOrATimedPreview() {
        val positions = rest.ordered()
        fun media(i: Int, running: Boolean, finished: Boolean = false, suppress: Boolean = false,
                  available: Boolean = true) =
            guideMedia(GuideUse.REST, positions[i], running, finished, suppress) { scope, _, side, still ->
                assertEquals("rest", scope)
                assertTrue(side in 0..1)
                assertEquals(running, still)
                available
            }
        for (i in positions.indices) {
            assertEquals(if (i in listOf(10, 15)) GuideMedia.STILL else GuideMedia.NONE, media(i, true))
            assertEquals(GuideMedia.NONE, media(i, false, finished = true))
            assertEquals(GuideMedia.NONE, media(i, false, suppress = true))
            assertEquals(GuideMedia.NONE, media(i, true, available = false))
            assertEquals(GuideMedia.TEXT, media(i, false, available = false))
        }
        assertEquals(GuideMedia.PREVIEW, media(16, false))
    }

    @Test fun alternativesUseTheirOwnSourceAndDoNotAddAnotherDuration() {
        val alternatives = rest.steps.filter { rest.alternativeText(it) != null }
        assertEquals(listOf("站姿弓步", "站姿穿针", "背阔肌拉伸", "站姿猫牛式和背阔肌拉伸"), alternatives.map { it.alternativeName })
        assertTrue(rest.alternativeDirections(alternatives.last()).contains(rest.steps.single { it.name == "背阔肌" }.text))
        val warm = spec.warmups.getValue("A")
        val cat = warm.steps.single { it.name == "猫牛式" }
        assertTrue(warm.alternativeText(cat).orEmpty().contains("双手扶"))
        assertNull(rest.alternativeText(cat))
        assertEquals(240, rest.steps.last().seconds)
        assertEquals(720, rest.ordered().sumOf { it.step.seconds ?: 0 })
    }

    @Test fun standingCatKeepsOriginalDoseDirectionsBreathAndOnlyItsOwnExtra() {
        for (day in listOf("A", "B", "C")) {
            val seq = spec.warmups.getValue(day)
            val step = seq.steps.single { it.name == "猫牛式" }
            assertNull(step.seconds)
            val help = checkNotNull(seq.alternativeText(step))
            assertEquals(help, seq.alternativeDirections(step))
            assertTrue(help.contains("6 次。双手扶长凳或桌沿"))
            assertTrue(help.contains(step.breathing))
            assertTrue(help.contains("做不满次数就少做"))
            assertEquals(day == "C", "猫牛式加 5 次" in help)
            assertFalse(listOf("YTW", "11 次", "四足跪姿", "每侧", "30 秒").any { it in help })
        }
    }

    @Test fun sharedClosingDoesNotBorrowDoseOrPersonaFromPreviousAlternative() {
        val close = rest.steps.last()
        val alternative = rest.alternativeDirections(close)
        assertTrue(listOf("站姿猫牛式", "双手扶长凳或桌沿", "吸气塌腰抬头", "背阔肌拉伸").all { it in alternative })
        assertFalse(listOf("30 秒", "6 次", "加 5 次", "四足跪姿").any { it in alternative })
        val latBreath = close.breathing.substringBefore("；")
        assertTrue(latBreath.isNotBlank() && alternative.substringAfter("背阔肌拉伸 · ").endsWith(latBreath))
        assertEquals(1, alternative.split(latBreath).size - 1)
        val original = closingDirections(close)
        assertTrue(original.contains(rest.steps.single { it.name == "婴儿式" }.text.substringBefore("。")))
        assertFalse(listOf("30 秒", "照上一项", "背阔肌拉伸").any { it in original })
        assertEquals(240, close.seconds)
    }
}
