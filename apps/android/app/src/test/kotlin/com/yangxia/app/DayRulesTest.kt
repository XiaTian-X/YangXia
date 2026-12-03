package com.yangxia.app

import com.yangxia.app.day.*
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.*
import java.io.File
import java.net.ConnectException
import java.time.Instant
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class DayRulesTest {
    private val date = "2026-12-03"
    private val spec = """{"version":1,"age":"a18","venue":"bw","questions":[
        {"id":"pain","text":"疼痛","outcome":"今天不练","symptom":"pain","notice":"停"},
        {"id":"calf","text":"小腿","outcome":"今天不练","symptom":"pain","notice":"停"},
        {"id":"dizzy","text":"头晕","outcome":"今天不练","symptom":"dizzy","notice":"停"},
        {"id":"chest","text":"胸闷","outcome":"今天不练","symptom":"chest","notice":"停"},
        {"id":"ill","text":"生病","outcome":"生病停练","recovery":"adult","notice":"休息"},
        {"id":"time","text":"时间不够","outcome":"精简版","variants":["short"],"notice":"精简"}],
        "variants":[{"id":"short","label":"精简版"}],"relax":[]}"""
    private val state = DayState(date,"照常",Symptoms(),false,emptyList(),emptyList(),emptyList())
    private val cache = DayCache("p","owner","Asia/Shanghai",Instant.parse("2026-12-03T15:59:59Z").toEpochMilli(),1000,4,spec,dayJson.encodeToString(state),null)
    private fun pending(e: DayEvent) = PendingDay(e.id,"p","owner",e.wire().toString(),0,true)
    private fun exercise(body: suspend DayRules.() -> Unit) = runBlocking {
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { DayRules(it).body() }
    }

    @Test fun profileMidnightAndClockChanges() {
        assertEquals(date, cache.profileDate(cache.syncedAt,1000))
        assertEquals("2026-12-04", cache.profileDate(cache.syncedAt+1000,2000))
        assertThrows(IllegalStateException::class.java) { cache.profileDate(cache.syncedAt+3600000,1000) }
        assertThrows(IllegalStateException::class.java) { cache.profileDate(cache.syncedAt,10) }
        assertFalse(ApiHttpException(503,"BUSY","").unreachable())
        assertFalse(ApiHttpException(409,"DAY_BLOCKED","").unreachable())
        assertTrue(ConnectException().unreachable())
    }

    @Test fun simultaneousStopsAndRecoverySurviveRestart() = exercise {
        val q = decide(spec,setOf("time","ill","dizzy","chest"),"A")
        assertEquals("今天不练",q.decision)
        assertTrue(q.variants.isEmpty())
        assertTrue(q.medical)
        assertEquals(Symptoms(dizzy=true,chest=true),q.symptoms)
        val e = DayEvent(date,q.symptoms,decision=q.decision,pending=true,recovery=q.recovery)
        assertEquals(setOf("schema","id","date","decision","symptoms","pending","recovery"), e.wire().keys)
        check(state,e)
        val rows = listOf(pending(e))
        val today = view(cache,date,rows,emptyList()).state
        assertTrue(today.blocked)
        assertEquals(listOf(e.id),today.pendingIds)
        assertTrue(runCatching { check(today,DayEvent(date,schema=ACTIVITY_FORMAT,category="跑步",minutes=10)) }.isFailure)
        check(today,DayEvent(date,schema=ACTIVITY_FORMAT,category="散步",minutes=10))
        val next = "2026-12-04"
        val tomorrow = view(cache,next,rows,emptyList()).state
        assertEquals(listOf(e.id),tomorrow.pendingIds)
        val checked = DayEvent(next,decision="照常",checkedIds=tomorrow.pendingIds)
        val done = view(cache,next,rows+pending(checked),emptyList()).state
        assertTrue(done.pendingIds.isEmpty())
        assertEquals(listOf(e.id),done.recoveries.map { it.id })
        assertFalse(done.symptoms.any)
        assertTrue(done.medicalIds.contains(e.id))
        assertTrue(done.cannotStart && done.cannotRelax)
    }

    @Test fun onlySameSplitAfterAnActuallyCompletedFirstPart() = exercise {
        val start = DayEvent(date,decision="照常",courseRecordId="c1",batchId="batch",variant="",half=false,part=1,parts=2)
        check(state,start)
        val rows = listOf(pending(start))
        val next = start.copy(id="next",courseRecordId="c2",part=2)
        assertTrue(runCatching { check(view(cache,date,rows,emptyList()).state,next) }.isFailure)
        val done = PendingSessionEntity("k","p","c1","a","h","2026-12-03T08:00:00Z",
            """{"symptoms":{"pain":false,"dizzy":false,"chest":false}}""",null,null,0,0,"owner",start.id,true)
        val complete = view(cache,date,rows,listOf(done)).state
        assertEquals(setOf("c1"),complete.done)
        check(complete,next)
        assertTrue(runCatching { check(complete,next.copy(batchId="reissued")) }.isFailure)
        assertFalse(complete.active(start.id,"c1"))
        val early = view(cache,date,rows,listOf(done.copy(completed=false))).state
        assertTrue(runCatching { check(early,next) }.isFailure)
        val other = view(cache,date,rows.map { it.copy(owner="other") },listOf(done.copy(owner="other"))).state
        assertTrue(other.starts.isEmpty())
        assertFalse(other.blocked)
    }

    @Test fun decisionCannotBeUpgradedByChangingCourse() = exercise {
        val d = decide(spec,setOf("time"),"A")
        assertEquals(listOf("short"),d.variants)
        val e = DayEvent(date,decision=d.decision,allowedVariants=d.variants)
        check(state,e)
        val limited = view(cache,date,listOf(pending(e)),emptyList()).state
        val normal = DayEvent(date,decision="照常",courseRecordId="c1",batchId="b",variant="",half=false,part=1,parts=1)
        assertTrue(runCatching { check(limited,normal) }.isFailure)
        check(limited,normal.copy(variant="short",decision="精简版"))
        assertTrue(runCatching { check(limited,normal.copy(variant="lower",decision="精简版")) }.isFailure)
    }

    @Test fun priorRecoveryRequiresCorrectEvidenceAndOnlyHalf() = exercise {
        val prior = Recovery("ill","2026-12-01","adult")
        val st = state.copy(recoveries=listOf(prior))
        assertFalse(st.cannotStart)
        assertTrue(st.cannotRelax)
        val start = DayEvent(date,decision="照常",courseRecordId="c",batchId="b",variant="",half=true,part=1,parts=1,recoveredIds=listOf("ill"))
        check(st,start)
        assertTrue(runCatching { check(st,start.copy(recoveredIds=null)) }.isFailure)
        assertTrue(runCatching { check(st,start.copy(half=false)) }.isFailure)
        assertTrue(runCatching { check(st.copy(medicalIds=listOf("later")),start) }.isFailure)
        assertTrue(runCatching { check(st.copy(recoveries=listOf(prior.copy(kind="senior"))),start) }.isFailure)
    }

    @Test fun unknownVersionAndCrossOwnerNeverGrantPermission() {
        val known = dayJson.decodeFromString(Readiness.serializer(),spec)
        known.checkSupported()
        assertThrows(IllegalArgumentException::class.java) { known.copy(version=99).checkSupported() }
        assertThrows(IllegalArgumentException::class.java) { known.copy(questions=known.questions.drop(1)).checkSupported() }
        assertThrows(IllegalStateException::class.java) { cache.copy(deviceZone="changed").profileDate(cache.syncedAt,1000) }
    }

    @Test fun restoredServerMayChangeVersionButCannotForgetRestrictions() {
        assertTrue(coversAfterRestore(state,state))
        val stopped = state.copy(blocked=true,decision="今天不练")
        assertFalse(coversAfterRestore(state,stopped))
        assertFalse(coversAfterRestore(stopped.copy(decision="按非训练日过"),stopped))
        val tomorrow = state.copy(date="2026-12-04")
        assertTrue(coversAfterRestore(tomorrow,stopped))
        assertFalse(coversAfterRestore(tomorrow,stopped.copy(pendingIds=listOf("old"))))
        assertFalse(coversAfterRestore(tomorrow,stopped.copy(medicalIds=listOf("old"))))
        assertFalse(coversAfterRestore(tomorrow,stopped.copy(fallIds=listOf("old"))))
        assertFalse(coversAfterRestore(tomorrow,stopped.copy(recoveries=listOf(Recovery("old",date,"teen")))))
        val missing = stopped.copy(medicalIds=listOf("old"))
        assertFalse(coversAfterRestore(tomorrow.copy(medicalIds=listOf("different")),missing))
        assertFalse(coversAfterRestore(tomorrow.copy(proofIds=listOf("different")),missing))
        assertTrue(coversAfterRestore(tomorrow.copy(proofIds=listOf("old")),missing))
        assertTrue(coversAfterRestore(tomorrow.copy(medicalIds=listOf("old")),missing))
        val recovery = stopped.copy(recoveries=listOf(Recovery("ill",date,"adult")))
        assertFalse(coversAfterRestore(tomorrow.copy(recoveries=listOf(Recovery("new",date,"adult"))),recovery))
        assertTrue(coversAfterRestore(tomorrow.copy(proofIds=listOf("ill")),recovery))
    }

    @Test fun conflictProofUsesTheOriginalIdsEvenOnADayWithoutStarts() {
        val before = state.copy(conflict=true,conflictIds=listOf("first","second"))
        val next = state.copy(date="2026-12-04")
        assertTrue(before.starts.isEmpty())
        assertFalse(coversAfterRestore(next,before))
        assertFalse(coversAfterRestore(next.copy(proofIds=listOf("first","other")),before))
        assertTrue(coversAfterRestore(next.copy(conflict=true,conflictIds=listOf("second"),proofIds=listOf("first")),before))
        assertTrue(coversAfterRestore(next.copy(proofIds=listOf("first","second")),before))
        // 同日已锁，核对冲突仍不能开第二练。
        assertFalse(coversAfterRestore(state.copy(proofIds=before.conflictIds),before.copy(blocked=true)))
        assertTrue(coversAfterRestore(state.copy(blocked=true,proofIds=before.conflictIds),before.copy(blocked=true)))
    }

    @Test fun gripPromptOnlyAppearsWhileTheOriginalDRowRemains() {
        val pair = dayJson.parseToJsonElement(File("src/androidTest/assets/grip-pair.json").readText()).jsonObject
        fun course(name: String) = dayJson.decodeFromJsonElement(CourseDto.serializer(), pair.getValue(name))
        val normal = course("normal")
        val r = dayJson.decodeFromString(Readiness.serializer(),spec).copy(variants=listOf(Variant("grip","替换",listOf("原文"))))
        assertEquals("原文",r.gripNotice(normal))
        assertNull(r.gripNotice(course("grip")))
        assertNull(r.gripNotice(normal.copy(source=normal.source.copy(day="C"))))
        for (source in listOf(normal.source.copy(half=true),normal.source.copy(variant="short"))) {
            val hint = r.gripNotice(normal.copy(source=source)).orEmpty()
            assertTrue(hint.contains("停止播放"))
            assertFalse(hint.contains("原文\n") || hint == "原文" || hint.any(Char::isDigit))
        }
        val noRow = normal.blocks.map { it.copy(items=it.items.filterNot { item -> item.exercise=="table-row" }) }
        assertNull(r.gripNotice(normal.copy(blocks=noRow)))
        val beats = listOf(10.0,30.0).map { TimelineEventDto(time=it,itemIndex=2,isSetFinalRep=true,cueType="rep") }
        val plan = PlayerPlanResultDto(normal,PlaybackSettingsDto(),timeline=TimelineDto(events=beats))
        val paused = WorkoutSessionState(course=normal,plan=plan,gripText=r.gripNotice(normal),playedEventIndices=listOf(0),elapsedSec=20.0)
        assertEquals("原文",paused.remainingGripText())
        assertNull(paused.copy(playedEventIndices=listOf(0,1)).remainingGripText())
        assertNull(paused.copy(elapsedSec=31.0).remainingGripText())
        assertNull(paused.copy(stopReason="已停练").remainingGripText())
    }
}
