package com.yangxia.app

import com.yangxia.app.service.finishedIndices
import com.yangxia.app.day.*
import com.yangxia.app.network.ApiHttpException
import com.yangxia.app.player.*
import com.yangxia.app.service.WorkoutPhaseStatus
import com.yangxia.app.service.WorkoutSessionState
import com.yangxia.app.storage.*
import com.yangxia.app.ui.screens.availableParts
import com.yangxia.app.ui.screens.recommendation
import java.io.File
import java.net.ConnectException
import java.time.Instant
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.*
import org.junit.Test

class DayRulesTest {
    @Test fun retryPreservesTheOriginalStartAndExplainsChangedSupervision() {
        val modes = mapOf("family" to "家人全程在旁", "accompanied" to "其他人全程在旁", "solo" to "独练")
        for ((mode, label) in modes) {
            val ticket = DayEvent(date, decision = "照常", supervision = mode, courseRecordId = "course")
            val next = ticket.copy(id = "retry")
            assertSame(ticket, ticket.retryStart(next, emptyList()))
            for (other in modes.keys - mode) {
                val message = assertThrows(IllegalStateException::class.java) {
                    ticket.retryStart(next.copy(supervision = other), emptyList())
                }.message.orEmpty()
                assertTrue(message.contains("“$label”") && message.contains("重新核对通过") && message.contains("今天请停练"))
            }
            assertThrows(IllegalStateException::class.java) { ticket.retryStart(next, listOf(ticket.id)) }
            assertThrows(IllegalStateException::class.java) { ticket.retryStart(next.copy(half = true), emptyList()) }
        }
    }

    @Test fun resumeRechecksTheSameAnswersAfterWaiting() {
        val gate = com.yangxia.app.service.ResumeChecks()
        val check = com.yangxia.app.ui.screens.SeniorCheck(SeniorPolicy(false, true))
        check.choose("family")
        val mode = check.capture()
        val first = gate.issue { mode() == "family" }
        assertTrue(gate.valid(first))
        check.choose(null)
        check.choose("family")
        assertFalse(gate.valid(first))

        val fields = com.yangxia.app.ui.screens.FieldChecks()
        fields.answer("器材", true)
        val gear = requireNotNull(fields.confirmed(listOf("器材")))
        val second = gate.issue { gear().isNotEmpty() }
        fields.clear()
        fields.answer("器材", true)
        assertFalse(gate.valid(second))

        val old = gate.issue { true }
        val current = gate.issue { true }
        assertFalse(gate.valid(old))
        assertTrue(gate.valid(current))
        gate.cancel()
        assertFalse(gate.valid(current))
    }

    private val date = "2026-12-03"
    private val spec = """{"version":1,"age":"a18","venue":"bw","questions":[
        {"id":"pain","text":"疼痛","outcome":"今天不练","symptom":"pain","notice":"停"},
        {"id":"calf","text":"小腿","outcome":"今天不练","symptom":"pain","notice":"停"},
        {"id":"dizzy","text":"头晕","outcome":"今天不练","symptom":"dizzy","notice":"停"},
        {"id":"chest","text":"胸闷","outcome":"今天不练","symptom":"chest","notice":"停"},
        {"id":"ill","text":"生病","outcome":"生病停练","recovery":"adult","notice":"休息"},
        {"id":"time","text":"时间不够","outcome":"精简版","variants":["short"],"notice":"精简"}],
        "variants":[{"id":"short","label":"精简版"}],"relax":[]}"""
    private val state = DayState(date,"照常",Symptoms(),false,emptyList(),emptyList(),emptyList(),recheckOn="2099-01-01")
    private val cache = DayCache("p","owner","Asia/Shanghai",Instant.parse("2026-12-03T15:59:59Z").toEpochMilli(),1000,4,spec,dayJson.encodeToString(state),null)
    private fun pending(e: DayEvent) = PendingDay(e.id,"p","owner",e.wire().toString(),0,true)
    private fun exercise(body: suspend DayRules.() -> Unit) = runBlocking {
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { DayRules(it).body() }
    }

    private fun teenCaches() = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText())
        .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject.values
        .map { it.jsonObject }.filter { it["age"] == JsonPrimitive("a13") }
        .map { cache.copy(spec = JsonObject(it + ("version" to JsonPrimitive(1))).toString()) }

    @Test fun teenHeadReportsDistinguishTodayFromMedicalReviewAfterMidnight() = exercise {
        val tomorrow = "2026-12-04"
        for (raw in teenCaches()) {
            val v = view(raw, date, emptyList(), emptyList())
            assertEquals(v.spec, supportedSpec(dayJson.encodeToString(v.spec)))
            val altered = raw.spec.replace("\"setsLess\":1", "\"setsLess\":1,\"take\":1")
            assertTrue(runCatching { supportedSpec(altered) }.exceptionOrNull() is DayUnavailable)
            val combined = decide(raw.spec, setOf("hot", "hit-head", "head-medical"), "A")
            assertTrue(combined.medical && combined.variants.isEmpty() && combined.relax.isEmpty())
            assertEquals(v.spec.questions.filter { it.id in setOf("hit-head", "head-medical") }.map { it.notice }, combined.notices)
            for (id in listOf("hit-head", "head-medical")) {
                val event = answerEvent(v, setOf(id), null, "A", "reported")
                check(state, event)
                assertEquals("今天不练", event.decision)
                assertEquals(id == "head-medical", event.medical == true)
                assertFalse(event.wire().toString().contains(id))
                val prior = DayEvent(date, decision = "照常", priorId = event.id, priorDate = date, checkedIds = listOf(event.id))
                val old = listOf(pending(event), pending(prior))
                assertEquals(listOf(event.id), view(raw, date, old, emptyList()).state.pendingIds)
                assertEquals(listOf(event.id), view(raw, tomorrow, old, emptyList()).state.pendingIds)
                val revised = prior.copy(id = "new", teenSafetyChecked = true)
                check(view(raw, date, old, emptyList()).state, revised)
                val rows = old + pending(revised)
                val today = view(raw, date, rows, emptyList()).state
                assertTrue(today.cannotStart && today.cannotRelax && today.pendingIds.isEmpty())
                val next = view(raw, tomorrow, rows, emptyList()).state
                assertEquals(id == "head-medical", next.cannotStart)
                assertEquals(id == "head-medical", next.cannotRelax)
                assertTrue(view(raw, tomorrow, rows.take(1), emptyList()).state.pendingIds.contains(event.id))
            }
        }
    }

    @Test fun teenWeatherAppliesToEveryPartAndNeverChangesToOrdinaryOrAnotherAdjustment() = exercise {
        for (raw in teenCaches()) {
            val v = view(raw, date, emptyList(), emptyList())
            val normal = decide(raw.spec, emptySet(), "A")
            assertTrue("" in normal.variants && "hot" !in normal.variants)
            val weather = decide(raw.spec, setOf("hot"), "A")
            assertEquals(listOf("hot"), weather.variants)
            assertFalse(weather.optionalRest)
            assertTrue(weather.relax.isEmpty())
            for (other in listOf("cold", "pe", "exam")) {
                val mixed = decide(raw.spec, setOf("hot", other), "A")
                assertTrue(mixed.variants.isEmpty() && mixed.relax.isEmpty() && !mixed.optionalRest)
            }
            val sample = CourseItemDto(exercise = "sample", name = "样例", mode = "timed", sets = 1, duration = 1,
                quote = listOf("这天每个动作少做一组", "合成原文"))
            fun lesson(id: String, half: Boolean = false, training: Boolean = false, item: CourseItemDto = sample): CachedCourseEntity {
                val course = CourseDto(id = "teen", age = "a13", source = CourseSourceDto(day = "A", variant = id, half = half,
                    plan = "yangxia.plans/1", segment = 1), coaching = CoachingDto(training = training),
                    blocks = listOf(CourseBlockDto(items = listOf(item))))
                val env = DeliveryEnvelopeDto(course = course, checks = listOf(PreSessionCheckDto(kind = "readiness")))
                return CachedCourseEntity("row-$id", "p", "teen", "样例", 1, 1, "A", half, "hash",
                    dayJson.encodeToString(env), null, "active", null, "t", batchId = "batch", variant = id)
            }
            val regular = lesson("", item = sample.copy(sets = 2, quote = listOf("合成原文")))
            val hot = lesson("hot")
            val rows = listOf(regular, lesson("short"), lesson("low-bar"), hot)
            assertEquals(listOf(hot), v.availableParts(rows, weather, 1))
            assertTrue(v.availableParts(rows - hot, weather, 1).isEmpty())
            assertTrue(v.recommendation(rows - hot, weather, 1, false, hot = true).explanation.orEmpty().contains("不用改选照常"))
            for (invalid in listOf(lesson("hot", half = true), lesson("hot", training = true),
                lesson("hot", item = sample.copy(sets = null)), lesson("hot", item = sample.copy(quote = listOf("合成原文"))),
                lesson("hot", item = sample.copy(quote = sample.quote.take(1)))))
                assertTrue(runCatching { checkEnvelope(invalid, listOf(invalid), v.spec) }.isFailure)
            val hotEnv = checkEnvelope(hot, rows, v.spec)
            val answers = DayAnswers(v.identity, setOf("hot"), safetyChecked = true, teenSafetyChecked = true, warmup = { true })
            assertTrue(runCatching { openEvent(v, hot, hotEnv, answers.copy(teenSafetyChecked = false)) }.isFailure)
            val start = openEvent(v, hot, hotEnv, answers)
            assertEquals("精简版", start.decision)
            assertEquals("hot", start.variant)
            assertTrue(runCatching { openEvent(v, regular, checkEnvelope(regular, rows, v.spec), answers) }.isFailure)
            val first = Start("first", "before", "batch", "", false, 1, 2)
            val later = v.copy(state = v.state.copy(starts = listOf(first), completedStartIds = listOf("first"),
                closedStartIds = listOf("first"), allowedVariants = listOf("")))
            val next = regular.copy(part = 2, parts = 2)
            assertTrue(later.availableParts(listOf(next), weather, 2).isEmpty())
            assertTrue(runCatching { openEvent(later, next, checkEnvelope(regular, rows, v.spec), answers) }.isFailure)
            assertEquals(listOf(next), later.availableParts(listOf(next), normal, 2))
        }
    }

    @Test fun recheckBlocksPlaybackAndRelaxationAtProfileMidnightButKeepsReports() = exercise {
        val next = "2026-12-04"
        val held = state.copy(recheckOn=next, starts=listOf(Start("one","row","b","",false,1,1)))
        assertTrue(held.active("one","row"))
        assertFalse(held.copy(recheckOn=null).active("one","row"))
        val stop = DayEvent(next,decision="今天不练",pending=true)
        val due = view(cache.copy(state=dayJson.encodeToString(held)),next,listOf(pending(stop)),emptyList()).state
        assertTrue(due.needsSync && due.cannotStart && due.cannotRelax)
        assertEquals(mapOf(stop.id to next),due.pendingDates)
    }

    @Test fun restoreCannotWidenSpecificRelaxItems() {
        val narrow = state.copy(blocked=true, decision="按非训练日过", allowedRelax=listOf("walk30"))
        assertFalse(coversAfterRestore(narrow.copy(allowedRelax=listOf("stroll")), narrow))
        assertFalse(coversAfterRestore(narrow.copy(allowedRelax=null), narrow))
        assertTrue(coversAfterRestore(narrow.copy(allowedRelax=emptyList()), narrow))
    }

    @Test fun seniorCheckIsPerAttemptAndDoesNotRememberAnswers() {
        val home = PreSessionCheckDto(condition="家里没有别人",recorded=false,conservative=true)
        val step = PreSessionCheckDto(condition="本次上下台阶陪同",conservative=false)
        assertTrue(independentChecks(listOf(home,step),true).isEmpty())
        assertFalse(supervisionFits(listOf(home,step),"solo"))
        assertTrue(supervisionFits(listOf(home,step),"accompanied"))
        assertEquals(false,step.fromSupervision("accompanied"))
        assertEquals(true,step.fromSupervision("family"))
        assertFalse(SeniorPolicy(false,true).retaining("accompanied").allows("solo"))
        assertFalse(SeniorPolicy(false,true).retaining("family").allows("accompanied"))
        assertFalse(SeniorPolicy(true,true).allows("solo"))
        assertFalse(SeniorPolicy(true,true).allows("accompanied"))
        assertTrue(SeniorPolicy(true,false).allows("family"))
        assertFalse(SeniorPolicy(false,false).allows("solo"))
        val check = com.yangxia.app.ui.screens.SeniorCheck(SeniorPolicy(false,true))
        assertFalse(check.ready)
        check.choose("solo")
        repeat(3) { check.toggle(it) }
        assertFalse(check.ready)
        check.toggle(3)
        val old = check.capture()
        assertEquals("solo",old())
        check.toggle(1)
        check.toggle(1)
        assertNull(old())
        assertEquals("solo",check.mode)
        check.choose(null)
        assertFalse(check.ready)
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
        val checked = DayEvent(next,decision="照常",priorId=e.id,priorDate=date,checkedIds=tomorrow.pendingIds)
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

    @Test fun pendingReportDatesStayWithOriginalDayOwnerAndProfile() = exercise {
        val tomorrow = "2026-12-04"
        val other = pending(DayEvent(tomorrow, decision = "照常"))
        val pain = pending(DayEvent(date, Symptoms(pain = true), decision = "今天不练"))
        val delayed = pending(DayEvent(tomorrow, Symptoms(chest = true), decision = "今天不练",
            priorId = pain.id, priorDate = date, checkedIds = listOf(pain.id)))
        val workout = PendingSessionEntity("k","p","c1","a","h","2026-12-02T16:10:00Z",
            """{"symptoms":{"pain":false,"dizzy":true,"chest":false}}""",null,null,0,0,"owner","start",false)
        assertTrue(pain.hasEarlierReport(tomorrow))
        assertTrue(delayed.hasEarlierReport(tomorrow))
        assertFalse(pain.hasEarlierReport(date))
        assertFalse(other.hasEarlierReport("2026-12-05"))
        val local = view(cache, tomorrow, listOf(pain, delayed, other), listOf(workout))
        assertEquals(listOf(date), local.pendingReportDates)
        assertEquals(listOf(date), view(cache, tomorrow, emptyList(), listOf(workout)).pendingReportDates)
        val mine = view(cache, tomorrow, listOf(other, pain.copy(owner = "old"), delayed.copy(profileId = "q")),
            listOf(workout.copy(owner = "old"), workout.copy(profileId = "q")))
        assertEquals(1, mine.queued)
        assertTrue(mine.pendingReportDates.isEmpty())
        assertFalse(mine.state.blocked)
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

    private fun cached(course: CourseDto, id: String): CachedCourseEntity {
        val env = DeliveryEnvelopeDto(profileId="p", week=2, day="D", snapshotHash=id, course=course,
            checks=listOf(PreSessionCheckDto(kind="readiness")))
        return CachedCourseEntity(id,"p",course.id,course.name,1,2,"D",false,id,dayJson.encodeToString(env),
            null,"active",null,"t",batchId="batch",variant=course.source.variant.orEmpty())
    }

    @Test fun offeredTextIsScopedToTheExactDayAndPart() {
        val identity = listOf("session-grant", "p", "2026-12-01", "Asia/Shanghai", "plan")
        val part = cached(CourseDto(id = "lesson"), "c1").copy(parts = 2)
        val offer = OfferedLesson(identity, part.courseRecordId, part.snapshotHash, part.part)
        assertTrue(offer.matches(identity, part))
        identity.indices.forEach { index ->
            assertFalse(offer.matches(identity.toMutableList().also { it[index] = "changed" }, part))
        }
        assertFalse(offer.matches(identity, part.copy(part = 2)))
        assertFalse(offer.matches(identity, part.copy(snapshotHash = "new")))
        assertFalse(offer.matches(identity, part.copy(courseRecordId = "replacement")))
        assertNull(DayAnswers(identity).offeredLesson)
    }

    @Test fun stretchFollowsEachCompletedActivePartAndStopsOnLaterRestrictions() = exercise {
        val guide = StretchSequence("整理", emptyList(), listOf(StretchStep("动作","做法","呼吸",false)))
        val rules = dayJson.decodeFromString(Readiness.serializer(),spec).copy(stretches = mapOf("D" to guide))
        val rows = (1..2).map { cached(CourseDto(id = "lesson"),"c$it").copy(part = it, parts = 2) }
        val opened = rows.map { Start("start${it.part}",it.courseRecordId,it.batchId,it.variant,it.half,it.part,it.parts) }
        val finished = opened.map { it.id }
        val complete = state.copy(starts = opened, completedStartIds = finished, closedStartIds = finished, allowedVariants = listOf(""))
        val day = DayView(cache,rules,complete,0)
        assertEquals(guide,day.afterPractice(rows))
        val firstOnly = complete.copy(starts = opened.take(1), completedStartIds = finished.take(1), closedStartIds = finished.take(1))
        assertEquals(guide,day.copy(state = firstOnly).afterPractice(rows))
        assertNull(day.copy(state = firstOnly.copy(completedStartIds = emptyList())).afterPractice(rows))
        assertNull(day.copy(state = complete.copy(completedStartIds = finished.take(1))).afterPractice(rows))
        assertNull(day.afterPractice(rows.take(1)))
        assertNull(day.afterPractice(listOf(rows.first(),rows.last().copy(status = "invalidated"))))
        assertNull(day.copy(state = complete.copy(allowedVariants = listOf("short"))).afterPractice(rows))
        // 离线补入“按非训练日过”后仍可看适用的放松项目，不能重开原训练日整理。
        val base = cache.copy(state = dayJson.encodeToString(complete))
        val later = view(base,date,listOf(pending(DayEvent(date,decision = "按非训练日过"))),emptyList())
        assertFalse(later.state.cannotRelax)
        assertTrue(later.state.blocked)
        assertNull(later.copy(spec = rules).afterPractice(rows))
    }

    @Test fun staleAlternatingCacheCannotPlayWithTheWrongCountOrStartingSide() {
        val course = dayJson.decodeFromString(CourseDto.serializer(),File("../../../contracts/fixtures/courses/alternating.json").readText())
        fun allowed(c: CourseDto) = runCatching { val row = cached(c,"test"); checkEnvelope(row,listOf(row)) }.isSuccess
        assertTrue(allowed(course))
        assertFalse(allowed(course.copy(age="a13")))
        val item = course.allItems().first()
        for (bad in listOf(item.copy(perSide=true),item.copy(alternate=null),item.copy(mode="reps"),item.copy(exercise="shoulder-tap"))) {
            assertFalse(allowed(course.copy(blocks=listOf(CourseBlockDto(items=listOf(bad))))))
        }
    }

    @Test fun realGripTimelineKeepsOnlyUntouchedRowsAndCountsOnlyFinishedOriginalSets() = runBlocking {
        val pair = dayJson.parseToJsonElement(File("src/androidTest/assets/grip-pair.json").readText()).jsonObject
        fun course(name: String) = dayJson.decodeFromJsonElement(CourseDto.serializer(),pair.getValue(name))
        val c = course("normal")
        val rows = listOf(cached(c,"normal"),cached(course("grip"),"grip"))
        val rules = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText()).jsonObject
            .getValue("readiness").jsonObject.getValue("byProduct").jsonObject.getValue(c.source.product)
        val r = dayJson.decodeFromJsonElement(Readiness.serializer(),rules)
        val opened = state.copy(starts=listOf(Start("start","normal","batch","",false,1,1)),allowedVariants=listOf(""))
        val day = DayView(cache,r,opened,0)
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { player ->
            val json = pair.getValue("normal").toString()
            val plan = player.buildPlayerPlan(json,"{}",null)
            val e = plan.timeline.events
            fun stopped(t: Double) = WorkoutSessionState(status=WorkoutPhaseStatus.COMPLETED,profileId="p",
                courseRecordId="normal",courseSnapshotHash="normal",course=c,plan=plan,elapsedSec=t,
                playedEventIndices=e.indices.takeWhile { e[it].time <= t },startEventId="start",early=true,gripText=r.gripNotice(c))
            val rowEnd = e.last { it.phaseGroup == "ex-2-set-1" && it.cueType == "rep" }
            val mid = stopped(rowEnd.time + rowEnd.beatDur / 2)
            val guide = checkNotNull(gripRemainder(mid,day,rows))
            assertTrue(guide.interrupted)
            assertEquals(listOf("glute-bridge","plank"),guide.rounds.first().map { it.exercise })
            assertEquals("superman",guide.rounds[1][2].exercise)
            // 首次停播仍可核对剩余整组。退出时不能确定做到了哪一轮，重建总结不得重新引导。
            val record = WorkoutSessionRecord(startEventId = "start", profileId = "p", profileCode = "test",
                originalOwner = cache.owner, courseRecordId = "normal", courseSnapshotHash = "normal", course = c,
                courseJson = json, plan = plan, settings = plan.effectiveSettings,
                startedAtIso = "2026-12-03T03:00:00Z", gripText = mid.gripText)
            val gripStop = mid.copy(gripStopped = true)
            assertNotNull(gripRemainder(gripStop, day, rows))
            val restored = StoredWorkout(record, gripStop.checkpoint(mid.playedEventIndices.size)).toCompletedSessionState()
            assertNull(gripRemainder(restored, day, rows))
            assertEquals(mid.finishedIndices(), restored.finishedIndices())
            assertEquals(0,player.computeSetsDone(json,dayJson.encodeToString(plan.timeline),mid.finishedIndices())[2])
            val rest = stopped(e.first { it.state == "rest" }.time)
            assertTrue(checkNotNull(gripRemainder(rest,day,rows)).startsNewRound)
            assertEquals(1,player.computeSetsDone(json,dayJson.encodeToString(plan.timeline),rest.finishedIndices())[2])
            val last = stopped(e.first { it.phaseGroup == "ex-2-set-3" && it.state == "action" }.time)
            assertNull(gripRemainder(last,day,rows))
        }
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

    @Test fun consumedUnclosedStartBlocksReentryWhileUnconsumedTicketAllowsRetry() {
        val start = Start("start-1", "course-1", "batch-1", "", false, 1, 2)
        val parsedSpec = dayJson.decodeFromString(Readiness.serializer(), spec)
        val openState = state.copy(starts = listOf(start))
        val consumedView = DayView(cache, parsedSpec, openState, queued = 0, retryStartId = null)
        assertTrue(consumedView.hasConsumedUnclosedStart)

        val unconsumedTicketView = consumedView.copy(retryStartId = start.id)
        assertFalse(unconsumedTicketView.hasConsumedUnclosedStart)

        val earlyClosedView = consumedView.copy(state = openState.copy(closedStartIds = listOf(start.id)))
        assertFalse(earlyClosedView.hasConsumedUnclosedStart)

        val completedView = consumedView.copy(
            state = openState.copy(closedStartIds = listOf(start.id), completedStartIds = listOf(start.id)),
        )
        assertFalse(completedView.hasConsumedUnclosedStart)
    }
}
