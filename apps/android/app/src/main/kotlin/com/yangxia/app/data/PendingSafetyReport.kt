package com.yangxia.app.data

import com.yangxia.app.day.*

/** 仅在本次登录中保留未写入的当场报告。重试只用原输入生成同一事件，不接收补填的日期和答案。 */
internal class PendingSafetyReport private constructor(
    val original: DayView, val selection: DaySelection?, val event: DayEvent?,
) {
    val id = selection?.id ?: requireNotNull(event).id
    val capturedAt = System.currentTimeMillis()
    val verified = runCatching {
        original.cache.profileDate(capturedAt, android.os.SystemClock.elapsedRealtime()) == original.date
    }.getOrDefault(false)

    suspend fun resolve(rules: DayRules): DayEvent {
        val result = event ?: requireNotNull(selection).let {
            rules.answerEvent(original, it.yes, it.fall, it.day, it.id)
        }
        check(result.id == id && result.date == original.date && result.isStop()) { REFRESH_DAY }
        return result
    }

    companion object {
        private fun DayEvent.isStop() = courseRecordId == null && guide == null && checkedIds == null &&
            recoveryAssignmentId == null && relaxIds == null && (symptoms.any || decision in setOf("今天不练", "生病停练"))

        fun capture(v: DayView, event: DayEvent) = if (event.date == v.date && event.isStop())
            PendingSafetyReport(v, null, event) else null

        fun capture(v: DayView, choice: DaySelection): PendingSafetyReport? {
            val safety = choice.yes.singleOrNull()?.let { id -> v.spec.questions.any { it.id == id && it.safety } } == true
            if (!safety && choice.fall !in setOf("near", "fall")) return null
            return PendingSafetyReport(v, choice.copy(yes = choice.yes.toSet()), null)
        }
    }
}
