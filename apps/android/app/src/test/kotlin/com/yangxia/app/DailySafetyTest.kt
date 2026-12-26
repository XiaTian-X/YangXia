package com.yangxia.app

import com.yangxia.app.day.Question
import com.yangxia.app.day.Readiness
import com.yangxia.app.day.dayJson
import com.yangxia.app.day.checkedReadiness
import com.yangxia.app.day.DayUnavailable
import com.yangxia.app.day.REFRESH_TEEN
import com.yangxia.app.ui.screens.SafetyTopic
import com.yangxia.app.ui.screens.WORKOUT_SAFETY_TEXT
import com.yangxia.app.ui.screens.adultEmergency
import com.yangxia.app.ui.screens.currentEmergencyNotice
import com.yangxia.app.ui.screens.safetyPreview
import com.yangxia.app.ui.screens.safetyTopics
import java.io.File
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.*
import org.junit.Test

class DailySafetyTest {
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
