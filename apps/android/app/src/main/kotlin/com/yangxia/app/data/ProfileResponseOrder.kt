package com.yangxia.app.data

import com.yangxia.app.network.MobileActiveCourseDto

/** 同一份档案的发布批次包括原课、替代和各部分。旧清单缺批号时按训练日和半量范围核对。 */
internal fun MobileActiveCourseDto.samePublication(other: MobileActiveCourseDto): Boolean {
    if (id == other.id) return true
    if (batchId.isNotBlank() && other.batchId.isNotBlank()) return batchId == other.batchId
    return segment == other.segment && week == other.week && day == other.day && half == other.half &&
        (day.isNotBlank() || parts > 1 || other.parts > 1)
}

/**
 * 每份档案各一份，由仓库在同一把锁里使用。
 * 今天页按发出顺序落地，后一次已返回，前一次就不能再写缓存。
 * 明确的撤回优先于普通刷新和单课作废。只有后来已经确认恢复，才忽略恢复以前的撤回回应。
 */
internal class ProfileResponseOrder {
    private var serial = 0L
    private var latestToday = 0L
    private var latestRestriction = 0L
    private var generation = 0L
    private var recovered = 0L
    private var forgotten = false
    private var courseRevision = 0L
    private var courseVersion = 0
    private var activeIds = emptySet<String>()
    // 单课接口没有档案版本。明确作废的行不能被当时已发出的任何清单带回来。
    private val invalidatedThrough = mutableMapOf<String, Long>()

    fun invalidate() { generation++ }
    fun forget() { forgotten = true }

    inner class Request(private val today: Boolean) {
        private val number = ++serial
        private var started = generation
        private val initialRevision = courseRevision

        fun current() = !forgotten && started == generation && number >= latestRestriction && (!today || number >= latestToday)

        /** 新取回的今天可能在同版本内已经完成确认。更早发出的受限回执不得覆盖它。 */
        fun currentReceipt() = current() && number >= latestToday

        // 只有从发出到落地都没被另一份清单插队的 today 可以确认服务端确实回退。
        fun canRebase() = today && current() && number == serial && initialRevision == courseRevision
        fun rebase() {
            check(canRebase())
            invalidate()
            started = generation
        }

        fun acceptToday(): Boolean {
            if (!current()) return false
            latestToday = number
            return true
        }

        fun acceptWithdrawal() = !forgotten && number >= recovered

        fun markRecovery() { recovered = maxOf(recovered, number) }

        /**
         * 今天和补传都能撤下缓存。只在请求重叠时比较服务端档案版本，避免恢复旧备份后一直拒收。
         * 同版交叠取交集（告知更新不一定改档案版本）。旧服务没有清单且明确提示变化时，等下次刷新。
         */
        fun acceptCourses(version: Int?, ids: Set<String>): Set<String>? {
            if (forgotten) return null
            val v = version ?: Int.MAX_VALUE
            val overlaps = initialRevision != courseRevision
            if (overlaps && v < courseVersion) return null
            val eligible = ids.filterTo(mutableSetOf()) { number > (invalidatedThrough[it] ?: 0L) }
            activeIds = if (overlaps && v == courseVersion) activeIds intersect eligible else eligible
            courseVersion = v
            courseRevision++
            return activeIds
        }

        fun stillActive(id: String) = id in activeIds

        fun invalidateCourses(ids: Set<String>) {
            ids.forEach { invalidatedThrough[it] = serial }
            activeIds = activeIds - ids
            courseRevision++
        }

        /** 普通限制只使更早的允许回应失效，后发的今天请求仍可带回新的作废清单。 */
        fun invalidateOthers() {
            latestRestriction = maxOf(latestRestriction, number)
        }

        /** 撤回让全部在途请求失效，但仍可保存这次撤回附带的作废清单。 */
        fun withdraw() {
            invalidate()
            started = generation
        }
    }

    fun begin(today: Boolean = false) = Request(today)
}
