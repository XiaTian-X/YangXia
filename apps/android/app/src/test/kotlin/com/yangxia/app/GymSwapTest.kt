package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.player.*
import com.yangxia.app.storage.CachedCourseEntity
import kotlinx.serialization.encodeToString
import org.junit.Assert.*
import org.junit.Test

class GymSwapTest {
    private val prompts = listOf("占用","承重","就位退出","选重")
    private val rule = Variant("swap-cable","换低位划船",prompts + listOf("处方","呼吸"),"C",
        breathing="呼吸", order=2, kind="swap", from="gym-seated-row", to="gym-low-cable-row",
        prescription="处方", byWeek=mapOf("1" to SwapDose(3,10,90)), checks=prompts)
    private val spec = Readiness("a40","gym",emptyList(),listOf(rule),emptyList(),version=1)
    private val first = CourseItemDto(exercise="gym-lat-pulldown")
    private val before = CourseItemDto(exercise=rule.from!!,sets=3,reps=12,rest=90)
    private val replacement = before.copy(exercise=rule.to!!,name="低位划船",figure=rule.to,reps=10,
        tempo=TempoDto("up"),quote=listOf("处方","呼吸"),cues=CuesDto("做法","要点","错误","发力","呼吸"))

    private fun row(items: List<CourseItemDto>, alt: Boolean, part: Int = 1, parts: Int = 1,
                    checks: List<String> = if (alt) prompts else emptyList(), training: Boolean = false): CachedCourseEntity {
        val id = "row-$alt-$part"
        val source = CourseSourceDto(product="健身房样例",day="C",segment=1,type="标准",phase="稳定",variant=rule.id.takeIf { alt })
        val course = CourseDto(id=id,age="a40",source=source,coaching=CoachingDto(training=training,part=PartDto(part,parts)),
            blocks=listOf(CourseBlockDto(items=items)))
        val env = DeliveryEnvelopeDto(course=course,checks=listOf(PreSessionCheckDto(kind="readiness")) +
            checks.map { PreSessionCheckDto(kind="gear",condition="swap",ask=it) })
        return CachedCourseEntity(id,"profile",id,"样例",1,1,"C",false,id,dayJson.encodeToString(env),null,
            "active",null,"t",part,parts,"batch",source.variant.orEmpty())
    }
    private val base = row(listOf(first,before),false)
    private val alt = row(listOf(first,replacement),true)

    @Test fun eachPartUsesTheWholeLessonAndTheSameFourQuestions() {
        val a = row(listOf(first),true,1,2)
        val b = row(listOf(replacement),true,2,2)
        val all = listOf(base,b,a)
        for (part in listOf(a,b)) assertEquals(replacement,checkedLesson(part,all,spec).replacement)
        for (other in listOf(
            row(listOf(replacement),true,2,2,prompts.dropLast(1)),
            row(listOf(replacement),true,2,2,prompts.reversed()),
            row(listOf(replacement,replacement),true,2,2),
            row(listOf(before),true,2,2),
            b.copy(batchId="old"),
        )) assertTrue(runCatching { checkedLesson(a,listOf(base,a,other),spec) }.isFailure)
    }

    @Test fun rejectsStaleProofWrongPositionAndUnexpectedDose() {
        assertEquals(replacement,checkedLesson(alt,listOf(base,alt),spec).replacement)
        for (changed in listOf(null, spec.copy(age="a13"), spec.copy(venue="home"),
            spec.copy(variants=listOf(rule.copy(order=1))), spec.copy(variants=listOf(rule.copy(checks=prompts.reversed()))),
            spec.copy(variants=listOf(rule.copy(byWeek=emptyMap()))))) {
            assertTrue(runCatching { checkedLesson(alt,listOf(base,alt),changed) }.isFailure)
        }
        val damaged = listOf(replacement.copy(sets=4),replacement.copy(reps=12),replacement.copy(tempo=TempoDto("up",top=0.5)),
            replacement.copy(cues=null),replacement.copy(figure=before.exercise),replacement.copy(quote=emptyList()))
        for (bad in damaged.map { row(listOf(first,it),true) } + listOf(
            row(listOf(replacement,first),true), row(listOf(before,replacement),true),
            row(listOf(first,replacement),true,training=true), alt.copy(half=true)
        )) assertTrue(runCatching { checkedLesson(bad,listOf(base,bad),spec) }.isFailure)
        assertTrue(runCatching { checkedLesson(alt,listOf(alt),spec) }.isFailure)
        val stripped = row(listOf(first,replacement),false)
        assertTrue(runCatching { checkEnvelope(stripped,listOf(stripped),spec) }.isFailure)
    }
}
