package com.yangxia.app

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.ComposeTestRule
import com.yangxia.app.day.*
import com.yangxia.app.player.QuickJsTimelineProvider
import com.yangxia.app.storage.CachedCourseEntity
import com.yangxia.app.storage.DayCache
import com.yangxia.app.ui.screens.DayActions
import kotlinx.serialization.encodeToString
import java.time.LocalDate
import java.time.ZoneId

internal fun blankDay() = DayState(LocalDate.now(ZoneId.of("Asia/Shanghai")).toString(), "照常", Symptoms(), false, emptyList(), emptyList(), emptyList(), recheckOn="2099-01-01")

internal fun dayFixture(id: String, age: String, owner: String, state: DayState = blankDay(), retryStartId: String? = null): DayView {
    val questions = listOf("pain","calf","dizzy","chest","ill").map {
        Question(it,"安全项 $it",if (it == "ill") "生病停练" else "今天不练","先停",
            if (it == "ill") null else if (it == "calf") "pain" else it,
            if (it == "ill") (if (age == "a65") "senior" else "adult") else null)
    }
    val spec = Readiness(age,"home",questions,emptyList(),listOf(Relax("walk30","散步","散步"), Relax("breathe","呼吸","呼吸")),version=1)
    val cache = DayCache(id,owner,"Asia/Shanghai",System.currentTimeMillis(),android.os.SystemClock.elapsedRealtime(),
        1,dayJson.encodeToString(spec),dayJson.encodeToString(state),null)
    return DayView(cache,spec,state,0,retryStartId=retryStartId)
}

@Composable
internal fun fixtureActions(
    id: String, age: String, state: DayState = remember { blankDay() },
    hit: (Set<String>, String?) -> Unit = { _,_ -> },
    retryStartId: String? = null,
    start: (CachedCourseEntity) -> Unit = {},
): DayActions {
    val context = LocalContext.current
    val js = remember { QuickJsTimelineProvider({ context.assets.open("player-runtime.js").bufferedReader().use { it.readText() } }) }
    DisposableEffect(js) { onDispose { js.close() } }
    val view = remember(id, age, state, retryStartId) { dayFixture(id,age,"test",state,retryStartId) }
    return DayActions(DayScreen(view), DayRules(js), { _,_ -> },{ _,choice,saved -> hit(choice.yes,choice.fall); saved() },{ c,_ -> start(c) },{})
}

internal fun ComposeTestRule.answerSafety() {
    waitUntil(10_000) { onAllNodes(hasTestTag("day-safe") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
    onNodeWithTag("day-safe").performScrollTo().performClick()
    // 核对后才调用真实规则。等当前答案的结果或下一组选项，不能把 Compose 空闲当作计算完成。
    waitUntil(10_000) {
        onAllNodes(hasTestTag("day-result") or (hasTestTag("day-arrange") and isEnabled()))
            .fetchSemanticsNodes().isNotEmpty()
    }
}
