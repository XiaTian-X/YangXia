package com.yangxia.app

import com.yangxia.app.day.Question
import com.yangxia.app.day.DayRules
import com.yangxia.app.player.QuickJsTimelineProvider
import kotlinx.coroutines.runBlocking
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import com.yangxia.app.day.checkedReadiness
import com.yangxia.app.day.DayUnavailable
import com.yangxia.app.day.REFRESH_TEEN
import com.yangxia.app.ui.screens.SafetyTopic
import com.yangxia.app.ui.screens.WORKOUT_SAFETY_TEXT
import com.yangxia.app.ui.screens.adultEmergency
import com.yangxia.app.ui.screens.currentEmergencyNotice
import com.yangxia.app.ui.screens.emergencyAction
import com.yangxia.app.ui.screens.emergencyNotice
import com.yangxia.app.ui.screens.legacyEmergencyHelp
import com.yangxia.app.ui.screens.stopFallback
import com.yangxia.app.ui.screens.stopAdvice
import com.yangxia.app.consent.ConsentStep
import com.yangxia.app.ui.screens.safetyPreview
import com.yangxia.app.ui.screens.safetyTopics
import java.io.File
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class DailySafetyTest {
    @Test fun oldTrainingConsentIsReadOnlyWithoutChangingTheDocument() {
        for ((age, old) in mapOf(
            "a06" to "胸口疼休息几分钟不缓解，或者伴有大汗、喘不上气",
            "a13" to "胸痛、胸闷休息几分钟不缓解，或者伴有大汗、喘不上气、晕倒",
            "a65" to "胸痛、胸闷、胸口发紧（**坐下休息几分钟仍不缓解，或者伴有大汗、气短",
        )) {
            val step = ConsentStep("风险告知", "old", old)
            val help = checkNotNull(step.legacyEmergencyHelp())
            assertTrue(help.contains(emergencyNotice(age)) && help.contains("仅供查阅"))
            assertTrue(help.contains("120") && help.contains("其他地区"))
            assertEquals(old, step.text)
            assertNull(step.copy(scope = "菜单").legacyEmergencyHelp())
            assertNull(step.copy(kind = "健康信息").legacyEmergencyHelp())
            assertNull(step.copy(text = "天热，几分钟不缓解，打 120。").legacyEmergencyHelp())
            assertNull(step.copy(text = emergencyNotice(age)).legacyEmergencyHelp())
        }
    }

    @Test fun aFallAndLowSugarKeepAllUrgentSignsBeforeAnyOtherAdvice() {
        val senior = products.values.first { it.age == "a65" }
        for (fall in listOf("fall", "near")) for (q in listOf("glucoseSymptoms", "glucoseDizzy", "glucoseChest", "glucoseSpeech")) {
            val input = setOf(fall, q, "calf", "ill")
            val advice = senior.stopAdvice(input)
            val text = checkNotNull(advice.first)
            for (key in listOf("胸口发紧", "说话不清", "晕倒", "120", "不要自己起来", "不喂食", "不喂水", "问医生"))
                assertTrue(key, key in text)
            assertFalse("可以吃糖" in text)
            assertEquals(fall == "fall", "触发评估" in text)
            assertEquals(setOf("calf", "ill"), advice.questions)
            assertEquals(advice, senior.stopAdvice(input.reversed().toSet()))
        }
        assertEquals(setOf("glucoseSymptoms"), senior.stopAdvice(setOf("glucoseSymptoms")).questions)
    }

    @Test fun urgentInstructionsNeverWaitForLookupOrRequireAnAnswer() {
        val teen = products.values.first { it.age == "a13" }
        val senior = products.values.first { it.age == "a65" }
        assertTrue(emergencyAction(teen.age).contains("同时喊大人"))
        assertTrue(emergencyAction(senior.age).contains("先扶稳"))
        val t = teen.stopFallback(setOf("hit-head", "illChest", "hot")).joinToString()
        assertTrue(t.contains("120") && t.contains("昏迷") && t.contains("病后"))
        assertFalse(t.contains("减组") || t.contains("少做"))
        val s = senior.stopFallback(setOf("chest", "fall", "glucoseSpeech", "sleep")).joinToString()
        assertTrue(s.indexOf("120") in 0 until s.indexOf("吃糖"))
        for (key in listOf("说话不清", "不喂食", "不喂水", "不要自己起来", "有稳固座位", "就医")) assertTrue(key, key in s)
        assertFalse("走走" in s)
        for (id in listOf("chest", "glucoseSpeech", "glucoseChest", "dizzyMedical", "fall")) {
            val mixed = senior.stopFallback(setOf(id, "glucoseDizzy")).joinToString()
            assertTrue(id, "不喂食" in mixed && "不喂水" in mixed && "可以吃糖" !in mixed)
            assertTrue(id, mixed.indexOf("晕倒") in 0 until mixed.indexOf("吃糖"))
        }
        assertTrue(senior.stopFallback(setOf("glucoseSymptoms")).any { "只有意识清醒、能安全吞咽" in it })
        assertTrue(senior.stopFallback(setOf("sleep","tired")).isEmpty())
    }
    private val products = dayJson.parseToJsonElement(File("../../../contracts/fixtures/data/rules.json").readText())
        .jsonObject.getValue("readiness").jsonObject.getValue("byProduct").jsonObject
        .mapValues { dayJson.decodeFromJsonElement(Readiness.serializer(), it.value) }

    @Test fun adultEmergencyIsImmediateWithOldCacheAndWithTheCurrentTwelveProducts() {
        val old = "完全停练，去看医生。胸痛、胸闷坐下休息几分钟仍不缓解，马上打 120。恢复前还要核对病后条件。"
        val corrected = old.currentEmergencyNotice()
        assertFalse(corrected.contains("几分钟"))
        assertTrue(corrected.startsWith("完全停练，去看医生。"))
        assertTrue(corrected.endsWith("恢复前还要核对病后条件。"))
        assertEquals(corrected, corrected.currentEmergencyNotice())
        assertTrue(WORKOUT_SAFETY_TEXT.contains("立即拨打 120"))
        assertTrue(WORKOUT_SAFETY_TEXT.contains("未经专业审核，不是医学建议，不能替代医生的判断"))
        val adults = products.values.filter { adultEmergency(it.age) }
        assertEquals(12, adults.size)
        for (spec in adults) for (id in listOf("chest", "illChest")) {
            val original = spec.questions.single { it.id == id }
            val displayed = original.notice.currentEmergencyNotice()
            assertTrue(displayed.contains("立即拨打 120"))
            assertFalse(displayed.contains("几分钟"))
            assertTrue(original.medical && original.symptom == "chest" && original.outcome == "今天不练")
            if (id == "illChest") assertTrue(displayed.contains("恢复前还要核对病后条件"))
        }
        for (spec in products.values.filterNot { adultEmergency(it.age) })
            for (q in spec.questions) assertEquals(q.notice, q.notice.currentEmergencyNotice())
    }

    @Test fun everyStopQuestionAppearsOnceInItsOwnTopicAndAdjustmentQuestionsStayOut() {
        assertEquals(16, products.size)
        for ((name, spec) in products) {
            val topics = spec.safetyTopics()
            val expected = spec.questions.filter { it.safety }
            assertEquals(name, expected.sortedBy { it.id }, topics.values.flatten().sortedBy { it.id })
            val senior = spec.age == "a65"
            fun ids(topic: SafetyTopic) = topics[topic].orEmpty().map { it.id }
            assertEquals(name, if (spec.age == "a13") setOf("hit-head", "head-medical") else emptySet(), ids(SafetyTopic.HEAD).toSet())
            assertEquals(name, listOf("calf", "painMedical", "pain"), ids(SafetyTopic.PAIN))
            assertEquals(name, listOf("dizzyMedical", "dizzy"), ids(SafetyTopic.DIZZY))
            assertEquals(name, if (senior) listOf("chest") else listOf("illChest", "chest"), ids(SafetyTopic.CHEST))
            assertEquals(name, if (senior) listOf("ill") else listOf("postIll", "ill"), ids(SafetyTopic.ILL))
            assertEquals(name, if (senior) listOf("glucoseChest", "glucoseDizzy", "glucoseSymptoms", "glucoseSpeech", "glucose")
                else emptyList(), ids(SafetyTopic.GLUCOSE))
            assertEquals(name, when (spec.age) {
                "a65" -> listOf("otherMedical", "sleep", "pressure", "tired")
                "a13" -> listOf("otherMedical")
                else -> listOf("otherMedical", "overtime")
            }, ids(SafetyTopic.OTHER))
        }
    }

    @Test fun oldPhoneReportsGoThroughTheSameCombinationRulesBeforeDisplay() = runBlocking {
        QuickJsTimelineProvider({ File("src/main/assets/player-runtime.js").readText() }).use { js ->
            val rules = DayRules(js)
            for (spec in products.values.filter { it.age == "a65" || it.age == "a13" }) {
                val senior = spec.age == "a65"
                val old = spec.copy(questions = spec.questions.map { q ->
                    when {
                        senior && q.id in setOf("sleep", "tired") -> q.copy(notice = "只在家慢慢走走或者休息。")
                        senior && q.id == "chest" -> q.copy(notice = "胸痛、胸闷或胸口发紧，坐下休息几分钟仍不缓解或伴大汗、气短，马上打 120。")
                        !senior && q.id == "illChest" -> q.copy(notice = "胸痛、胸闷休息几分钟不缓解，或伴大汗、喘不上气、晕倒，马上打 120。恢复前还要核对病后条件。")
                        else -> q
                    }
                })
                val selected = if (senior) setOf("chest", "sleep", "glucoseSpeech", "tired")
                               else setOf("illChest", "hit-head", "hot")
                for (s in listOf(old, spec)) {
                    val decision = rules.decide(dayJson.encodeToString(s), selected, "A")
                    assertEquals("今天不练", decision.decision)
                    assertTrue(decision.medical && decision.symptoms.chest && decision.variants.isEmpty())
                    val message = decision.notices.joinToString()
                    assertTrue(message, "120" in message && "几分钟" !in message && "慢慢走走" !in message)
                    if (senior) {
                        assertTrue(message, "吞咽" in message && "说话不清" in message && "可以吃糖" !in message)
                        val ordinary = rules.decide(dayJson.encodeToString(s), setOf("sleep"), "")
                        assertFalse(ordinary.medical || ordinary.symptoms.any || ordinary.notices.any { "120" in it || "走走" in it })
                    } else {
                        assertTrue(message, "撞头" in message && "病后" in message && "少做一组" !in message)
                    }
                    val chest = rules.decide(dayJson.encodeToString(s), setOf("chest"), "")
                    assertTrue(chest.notices.any { "120" in it } && chest.notices.none { "几分钟" in it })
                }
            }
        }
    }

    @Test fun teenCacheRequiresBothStopRulesAndAnIndependentHotVersion() {
        val teens = products.values.filter { it.age == "a13" }
        assertEquals(2, teens.size)
        for (spec in teens.map { it.copy(version = 1) }) {
            val schedule = checkNotNull(spec.schedule)
            val hot = spec.variants.single { it.id == "hot" }
            fun bad(changed: Readiness) {
                val error = assertThrows(DayUnavailable::class.java) { checkedReadiness(dayJson.encodeToString(changed)) }
                assertEquals(REFRESH_TEEN, error.message)
            }
            fun changed(id: String, modify: (Question) -> Question) =
                spec.copy(questions = spec.questions.map { if (it.id == id) modify(it) else it })
            spec.checkSupported()
            for (id in listOf("hit-head", "head-medical", "hot")) {
                bad(spec.copy(questions = spec.questions.filterNot { it.id == id }))
                bad(changed(id) { it.copy(notice = "") })
                bad(changed(id) { it.copy(outcome = "照常") })
            }
            bad(changed("head-medical") { it.copy(medical = false) })
            bad(changed("hit-head") { it.copy(medical = true) })
            bad(changed("hot") { it.copy(variants = listOf("short")) })
            bad(changed("hot") { it.copy(optionalRest = true) })
            bad(changed("hot") { it.copy(relax = listOf("stretch")) })
            bad(spec.copy(schedule = schedule.copy(guideVariants = schedule.guideVariants - "hot")))
            val remaining = spec.variants - hot
            bad(spec.copy(variants = remaining))
            for (wrong in listOf(hot.copy(setsLess = 2), hot.copy(levelsDown = 1), hot.copy(levelsDown = 0),
                hot.copy(evidence = listOf("其他版本")), hot.copy(evidence = hot.evidence + "其他")))
                bad(spec.copy(variants = remaining + wrong))
        }
    }

    @Test fun previewsKeepAgeSpecificStopSignalsVisibleBeforeOpeningAnyTopic() {
        for ((name, spec) in products) {
            val topics = spec.safetyTopics()
            fun visible(topic: SafetyTopic, vararg signals: String) {
                val preview = topics.getValue(topic).safetyPreview()
                assertFalse("$name · $topic 未识别现行原题", '？' in preview)
                for (signal in signals) assertTrue("$name · $topic 漏了 $signal", signal in preview)
            }
            visible(SafetyTopic.PAIN, "一侧小腿突然又肿又疼", "关节肿痛", "关节痛", "刺痛", "反复", "不缓解", "就医")
            visible(SafetyTopic.DIZZY, "头晕", "眼前发黑", "反复", "不缓解", "站不稳", "快晕倒", "晕倒过")
            visible(SafetyTopic.CHEST, "胸痛", "胸闷", "心慌", "异常气短")
            visible(SafetyTopic.ILL, "发烧", if (spec.age == "a65") "没好" else "未好")
            visible(SafetyTopic.OTHER, "安全须知", "就医", "不缓解", "反复")
            when (spec.age) {
                "a65" -> {
                    visible(SafetyTopic.GLUCOSE, "心慌", "头晕", "手抖", "出汗", "特别饿", "说话糊涂", "还没吃饭")
                    visible(SafetyTopic.CHEST, "胸口发紧")
                    visible(SafetyTopic.ILL, "感冒浑身不舒服", "拉肚子")
                    visible(SafetyTopic.OTHER, "几乎没睡", "血压", "高或低很多", "医生说的范围", "太累或不舒服")
                }
                "a13" -> {
                    visible(SafetyTopic.CHEST, "生病时", "病后活动", "喘得比平时厉害")
                    visible(SafetyTopic.ILL, "全身酸痛", "咳嗽得厉害", "拉肚子", "呕吐", "活动就特别累", "轻微鼻咽症状除外")
                }
                else -> {
                    visible(SafetyTopic.CHEST, "咳嗽到胸口发闷", "病后")
                    visible(SafetyTopic.ILL, "浑身酸痛", "病后明显更容易累", "轻微鼻咽症状除外")
                    visible(SafetyTopic.OTHER, "加班到 21:00 之后")
                }
            }
        }
    }

    @Test fun unknownChangedAndPartialQuestionsUseTheSuppliedTextEvenInTheOverview() {
        val spec = products.getValue("18-39岁-居家版")
        val added = Question("new", "新停练题的完整原文吗？", "今天不练", "样例")
        val updated = spec.questions.single { it.id == "pain" }.copy(text = "改版后须核对的新条件吗？")
        val questions = spec.questions.filterNot { it.id in setOf("pain", "dizzyMedical") } + updated + added
        val topics = spec.copy(questions = questions).safetyTopics()
        for (q in listOf(added, updated, questions.single { it.id == "dizzy" })) {
            val group = topics.values.single { q in it }
            assertTrue(q.id, q.text in group.safetyPreview())
        }
        assertFalse("不能补入已缺失的条件", "今天晕倒过" in topics.getValue(SafetyTopic.DIZZY).safetyPreview())
    }
}
