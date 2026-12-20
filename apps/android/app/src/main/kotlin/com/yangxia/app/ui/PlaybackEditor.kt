package com.yangxia.app.ui

import com.yangxia.app.data.PlaybackPreferences
import com.yangxia.app.data.PlaybackSnapshot
import com.yangxia.app.data.SavedPlayback
import com.yangxia.app.network.ApiHttpException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive

internal data class PlaybackDraft(
    val base: PlaybackSnapshot,
    val choice: PlaybackPreferences = base.values,
    val choosingCount: Boolean = false,
) {
    val changes get() = choice.changesFrom(base.values)
    val canSave get() = !choosingCount && changes != PlaybackPreferences()

    /** 原来没有选全程，开关来回切换恢复进来时的值，包括未设置、0 和大于 10 的旧值。 */
    fun toggleAll(enabled: Boolean): PlaybackDraft {
        if (enabled) return copy(choice = choice.copy(lead = PlaybackPreferences.ALL), choosingCount = false)
        val wasAll = base.values.lead == PlaybackPreferences.ALL
        return copy(choice = choice.copy(lead = base.values.lead), choosingCount = wasAll)
    }

    fun chooseCount(value: Int): PlaybackDraft {
        require(value in 0..10 && (choosingCount || choice.lead != PlaybackPreferences.ALL))
        return copy(choice = choice.copy(lead = JsonPrimitive(value)), choosingCount = false)
    }
}

internal data class PlaybackPanel(
    val draft: PlaybackDraft? = null,
    val message: String = "",
    val busy: Boolean = false,
    val needsRead: Boolean = true,
    val compare: Boolean = false,
)

/** 0 不启动试听。只报告请求未成功，启动不代表用户听到了完整的一句。 */
internal fun voiceSampleError(volume: Int, play: (Int) -> Boolean): String? {
    if (volume <= 0) return null
    return if (runCatching { play(volume) }.getOrDefault(false)) null else "试听口令暂时无法完整播放。"
}

/** 每次进设置单独创建。只保存用户明确修改的选项，写入结果与读回课程的结果分开。 */
internal class PlaybackEditor(
    val profileId: String,
    private val scope: CoroutineScope,
    private val current: () -> Boolean,
    private val read: suspend () -> PlaybackSnapshot,
    private val write: suspend (PlaybackSnapshot, PlaybackPreferences) -> SavedPlayback,
    private val refresh: suspend () -> Unit,
    private val upgrade: (Int) -> Unit,
) {
    private val panel = MutableStateFlow(PlaybackPanel())
    val state = panel.asStateFlow()

    fun clearAfterWithdrawal() {
        panel.value = PlaybackPanel()
    }

    fun edit(previous: PlaybackDraft, next: PlaybackDraft) {
        val view = state.value
        if (!current() || view.busy || view.needsRead || view.draft !== previous || next.base !== previous.base) return
        panel.value = view.copy(draft = next, message = "")
    }

    fun reload() {
        val view = state.value
        if (!current() || !view.needsRead || view.busy) return
        panel.value = view.copy(busy = true, message = "正在核对档案设置…")
        scope.launch { checkLatest(view.draft?.changes) }
    }

    private fun handleAccessError(e: Exception, saved: Boolean = false): Boolean {
        if (e !is ApiHttpException) return false
        if (e.isUpgradeRequired) upgrade(e.minVersionCode ?: 0)
        // 反向代理也可能返回 401、403 或 404。保留同一页面已有的写入结果，不再展示旧档案内容。
        val lost = e.isAuthLost || e.code in setOf("GRANT_CHANGED", "FORBIDDEN", "PROFILE_NOT_FOUND", "CONSENT_WITHDRAWN")
        if (!e.isUpgradeRequired && !lost && e.status !in listOf(401, 403, 404)) return false
        panel.value = PlaybackPanel(message = if (saved && !lost && !e.isUpgradeRequired)
            "档案偏好已保存。课程暂未刷新，请回到「今天」点「刷新」核对。"
        else "暂时无法核对档案授权，请回到「今天」点「刷新」。")
        return true
    }

    private suspend fun checkLatest(changes: PlaybackPreferences?, conflict: Boolean = false) {
        if (!current()) return
        val latest = try {
            read()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (!current() || handleAccessError(e)) return
            val message = when {
                changes == null -> "暂时没取到档案设置。联网后请重新核对。本机设置仍可使用。"
                conflict -> "档案已变化，修改未保存。请联网重新核对。"
                else -> "尚不能确定是否已保存。请联网核对当前值，无需重复提交。"
            }
            panel.value = state.value.copy(message = message, busy = false, needsRead = true)
            return
        }
        if (!current()) return
        val restored = PlaybackDraft(latest, changes?.let(latest.values::applying) ?: latest.values)
        val message = when {
            changes == null -> ""
            !restored.canSave -> "当前设置已一致。"
            conflict -> "档案已变化，本次未保存。请对照当前设置再决定是否同步。"
            else -> "当前设置与本次修改不同。请先核对，再决定是否同步。"
        }
        panel.value = PlaybackPanel(restored, message, needsRead = false, compare = changes != null && restored.canSave)
    }

    fun save(draft: PlaybackDraft) {
        val view = state.value
        if (!current() || view.busy || view.needsRead || view.draft !== draft || !draft.canSave) return
        panel.value = view.copy(busy = true, message = "正在保存…")
        scope.launch {
            if (!current()) return@launch
            val saved = try {
                write(draft.base, draft.changes)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (!current() || handleAccessError(e)) return@launch
                if (e is ApiHttpException && e.status in listOf(400, 422)) {
                    panel.value = view.copy(message = "设置未保存。请核对领呼吸次数、领完后的提示和报数时机。")
                    return@launch
                }
                panel.value = view.copy(busy = true, needsRead = true, message = "正在重新核对档案设置…")
                checkLatest(draft.changes, (e as? ApiHttpException)?.code == "VERSION_CONFLICT")
                return@launch
            }
            if (!current()) return@launch
            if (!saved.cached) {
                panel.value = PlaybackPanel(message = "档案偏好已保存，本机设置尚未核对。请联网重新核对，无需再次提交。")
                return@launch
            }
            val result = PlaybackPanel(PlaybackDraft(saved.snapshot), "档案偏好已保存。", needsRead = false)
            panel.value = result.copy(busy = true, message = "档案偏好已保存，正在刷新课程…")
            try {
                refresh()
                if (current()) panel.value = result
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (current() && !handleAccessError(e, saved = true)) {
                    panel.value = result.copy(message = "档案偏好已保存。回到「今天」点「刷新」核对课程。")
                }
            }
        }
    }
}
