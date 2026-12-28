package com.yangxia.app.ui.screens

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import com.yangxia.app.day.DayView
import com.yangxia.app.day.paused
import com.yangxia.app.day.reviewRestricted
import com.yangxia.app.ui.theme.YangXiaColors as C

private const val VISIBLE_ROWS = 2

internal fun DayView.priorActivityLines(allowDetails: Boolean): List<String> {
    if (cache.blocked != null || cache.owner.isBlank() || queued == 0) return emptyList()
    val showNames = allowDetails && !reviewRestricted && !state.paused && !state.needsSync && pendingReportDates.isEmpty()
    return priorActivities.filter { it.date < date }
        .groupingBy { it.date to it.label.takeIf { showNames } }.eachCount()
        .map { (item, count) ->
            val (day, name) = item
            val what = if (showNames) name ?: "独立活动" else "记录"
            "$day · $what" + (if (count > 1) "（$count 条）" else "") + "待传"
        }
}

/** 这里只说明本机待传，和今天的活动、完成状态及开练条件分开。 */
@Composable
internal fun PendingActivityNotice(v: DayView, allowDetails: Boolean) {
    val rows = remember(v, allowDetails) { v.priorActivityLines(allowDetails) }
    if (rows.isEmpty()) return
    var expanded by remember(v.identity, rows) { mutableStateOf(false) }
    val visible = if (expanded) rows else rows.take(VISIBLE_ROWS)
    Text(visible.joinToString("\n") + "\n联网后按原日期同步，不用重记或补练。",
        color = C.Ink2, modifier = Modifier.testTag("prior-activity-notice"))
    if (rows.size > VISIBLE_ROWS) {
        TextButton(onClick = { expanded = !expanded }, modifier = Modifier.testTag("prior-activity-more")) {
            Text(if (expanded) "收起待传记录" else "查看全部待传活动")
        }
    }
}
