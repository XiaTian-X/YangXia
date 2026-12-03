package com.yangxia.app.data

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

    fun invalidate() { generation++ }
    fun forget() { forgotten = true }

    inner class Request(private val today: Boolean) {
        private val number = ++serial
        private var started = generation

        fun current() = !forgotten && started == generation && number >= latestRestriction && (!today || number >= latestToday)

        fun acceptToday(): Boolean {
            if (!current()) return false
            latestToday = number
            return true
        }

        fun acceptWithdrawal() = !forgotten && number >= recovered

        fun markRecovery() { recovered = maxOf(recovered, number) }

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
