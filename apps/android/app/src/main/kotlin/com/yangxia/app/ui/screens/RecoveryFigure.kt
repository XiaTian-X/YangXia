package com.yangxia.app.ui.screens

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.yangxia.app.ui.theme.YangXiaColors as C
import kotlinx.coroutines.delay
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlin.math.roundToInt

private const val CLOSING = "猫牛式和婴儿式"

// 离线资源仅有本地已审图形、各点的坐标序列和辨图提示。与网页共用同一份文件。
@Serializable
internal data class RecoveryShape(
    val kind: String, val coords: List<Int>, val stroke: Int? = null, val fill: Int? = null,
    val width: Float = 0f, val dash: Boolean = false, val rx: Float = 0f,
)

@Serializable
internal data class RecoveryDrawing(
    val name: String, val views: List<String>, val sided: Boolean, val hint: String, val second: String?,
    val frames: Int, val ms: Int, val tracks: List<FloatArray>, val shapes: List<RecoveryShape>,
    val large: Boolean = false,
) {
    fun at(index: Int, frame: Int) = tracks[index].let { it[if (it.size == 1) 0 else frame] }
    fun caption(side: Int) = if (side == 2 && second != null) second else hint

    fun valid() = views.size == 2 && views.none { it.isBlank() } && frames > 1 && ms > 0 && shapes.isNotEmpty() &&
        tracks.all { t -> (t.size == 1 || t.size == frames) && t.all { it in 0f..(if (large) 840f else 420f) } } &&
        shapes.all { shape ->
            shape.coords.all { it in tracks.indices } && when (shape.kind) {
                "circle" -> shape.coords.size == 3
                "line", "rect", "ellipse" -> shape.coords.size == 4
                "polygon" -> shape.coords.size >= 6 && shape.coords.size % 2 == 0
                "polyline" -> shape.coords.size >= 4 && shape.coords.size % 2 == 0
                else -> false
            }
        }
}

private inline fun <reified T> readFigures(file: String): List<T> = try {
    val raw = RecoveryDrawing::class.java.getResourceAsStream("/$file.json")
        ?.bufferedReader()?.use { it.readText() }
    if (raw == null) emptyList() else Json.decodeFromString<List<T>>(raw)
} catch (_: Exception) {
    emptyList() // 一区损坏不影响其他区和原文
}

private fun pack(file: String) = lazy { readFigures<RecoveryDrawing>(file) }
private val recoveryDrawings by pack("recovery-figures")
private val warmups by pack("guide-figures-warmup")
private val cooldowns by pack("guide-figures-cooldown")
private val previews by pack("guide-figures-preview")
private val standing by pack("guide-figures-standing")

@Serializable
private data class FigureRoute(
    val scope: String, val name: String, val pack: String, val panels: List<String>, val sided: Boolean,
    val hold: Int? = null,
)
private val routes by lazy { readFigures<FigureRoute>("guide-figures-index") }
private val letterFrames = listOf(14, 44, 74)
private fun titleOf(name: String) = when (name) {
    "dead-bug" -> "死虫式"
    "shoulder-tap" -> "平板肩点"
    "ytw" -> "俯卧 YTW"
    else -> name
}

internal data class GuideDrawing(val panels: List<RecoveryDrawing>, val hold: Int?)

// 同形或仍在帧轴内都不足以证明已核。原图只有这两个独立姿势的首帧获准静显。
internal fun verifiedGuideHold(scope: String, name: String, frame: Int?): Int? =
    frame?.takeIf { it == 0 && scope in listOf("rest", "cooldown") && name in listOf("背阔肌", "婴儿式") }

internal fun guideDrawing(scope: String, name: String, side: Int = 0, still: Boolean = false): GuideDrawing? {
    // 两个角度只演示原例。无另一侧轨迹，暂停也不能沿用上一侧。
    if (side !in 0..1) return null
    val route = routes.singleOrNull { it.scope == scope && it.name == name } ?: return null
    if (!route.sided && side != 0) return null
    val drawings = when (route.pack) {
        "recovery" -> recoveryDrawings
        "warmup" -> warmups
        "cooldown" -> cooldowns
        "preview" -> previews
        "standing" -> standing
        else -> return null
    }
    val expected = when (name) {
        CLOSING -> listOf("猫牛式", "婴儿式")
        "手腕" -> listOf("先让指尖朝前", "适应了：指尖朝向膝盖")
        else -> listOf(name)
    }
    if (route.panels != expected) return null
    val panels = expected.map { key ->
        val art = drawings.singleOrNull { it.name == key } ?: return null
        if (!art.valid() || art.sided != route.sided || key == "ytw" && art.frames <= letterFrames.last()) return null
        art
    }
    val hold = if (!route.sided && panels.size == 1 && route.pack == "recovery")
        verifiedGuideHold(scope, name, route.hold) else null
    if (still && hold == null) return null
    return GuideDrawing(panels, hold)
}

internal fun hasGuideFigure(scope: String, name: String, side: Int = 0, still: Boolean = false): Boolean =
    guideDrawing(scope, name, side, still) != null

internal fun recoveryDrawing(
    name: String, side: Int, alternative: Boolean = false, enabled: Boolean = true, child: Boolean = false,
): RecoveryDrawing? {
    if (!enabled || alternative || side !in 0..2 || name == "猫牛式") return null
    val key = if (name == CLOSING) (if (child) "婴儿式" else "猫牛式") else name
    return recoveryDrawings.singleOrNull { it.name == key }?.takeIf { it.valid() && (it.sided || side == 0) }
}

// 原图唯一的三位颜色是白色 #fff。兼容已发图包中的原数值。
internal fun figureInk(value: Int) = if (value == 0xfff) Color.White else Color(value or 0xff000000.toInt())

private fun RecoveryDrawing.viewWidth(view: Int) = when {
    large -> if (view == 0) 840f else 420f
    view == 0 -> 420f
    else -> 203f
}
private fun RecoveryDrawing.viewHeight() = if (large) 234f else 186f

private fun DrawScope.drawFigure(art: RecoveryDrawing, frame: Int, view: Int) {
    val width = art.viewWidth(view)
    val height = art.viewHeight()
    val left = if (art.large) (if (view == 2) 420f else 0f)
        else when (view) { 1 -> 6f; 2 -> 211f; else -> 0f }
    val ratio = minOf(size.width / width, size.height / height)
    withTransform({
        clipRect()
        translate((size.width - width * ratio) / 2, (size.height - height * ratio) / 2)
        scale(ratio, ratio, pivot = Offset.Zero)
        translate(-left, if (art.large) -32f else -30f)
    }) {
        for (shape in art.shapes) {
            fun at(i: Int) = art.at(shape.coords[i], frame)
            val origin = Offset(at(0), at(1))
            fun path() = Path().apply {
                moveTo(origin.x, origin.y)
                for (i in 2 until shape.coords.size step 2) lineTo(at(i), at(i + 1))
                if (shape.kind == "polygon") close()
            }
            shape.fill?.let { fill ->
                when (shape.kind) {
                    "rect" -> drawRoundRect(figureInk(fill), origin, Size(at(2), at(3)), CornerRadius(shape.rx))
                    "polygon" -> drawPath(path(), figureInk(fill))
                    "ellipse" -> drawOval(figureInk(fill), origin - Offset(at(2), at(3)), Size(2 * at(2), 2 * at(3)))
                    "circle" -> drawCircle(figureInk(fill), at(2), origin)
                }
            }
            shape.stroke?.let { stroke ->
                when (shape.kind) {
                    "line" -> drawLine(figureInk(stroke), origin, Offset(at(2), at(3)), strokeWidth = shape.width, cap = StrokeCap.Round,
                        pathEffect = if (shape.dash) PathEffect.dashPathEffect(floatArrayOf(4f, 4f)) else null)
                    "circle" -> drawCircle(figureInk(stroke), at(2), origin, style = Stroke(shape.width))
                    "rect" -> drawRoundRect(figureInk(stroke), origin, Size(at(2), at(3)), CornerRadius(shape.rx),
                        style = Stroke(shape.width))
                    "polyline" -> drawPath(path(), figureInk(stroke),
                        style = Stroke(shape.width, cap = StrokeCap.Round, join = StrokeJoin.Round))
                }
            }
        }
    }
}

@Composable
private fun FigureChoices(labels: List<String>, selected: Int, tag: String, select: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        labels.forEachIndexed { index, label ->
            val active = index == selected
            Box(
                Modifier.weight(1f).heightIn(min = 48.dp).testTag("recovery-figure-$tag-$index")
                    .background(if (active) C.AccentSoft else C.Surface2, RoundedCornerShape(10.dp))
                    .selectable(active, role = Role.Tab) { select(index) },
                contentAlignment = Alignment.Center,
            ) {
                Text(label.substringBefore('（'), color = if (active) C.AccentStrong else C.Ink2,
                    fontSize = 14.sp, textAlign = TextAlign.Center)
            }
        }
    }
}

/** 由已核原 stretches.rest 的恢复选修调用。无练习计时、换侧、音频或记录回调。 */
@Composable
internal fun RecoveryFigure(
    name: String, side: Int = 0, alternative: Boolean = false, enabled: Boolean = true,
) {
    if (!enabled) return
    if (alternative) {
        Text("替代姿势暂无对应图，请看本项原文。", color = C.Ink2, fontSize = 13.sp)
        return
    }
    var child by remember(name, side) { mutableStateOf(false) }
    val art = recoveryDrawing(name, side, child = child) ?: return
    Column(Modifier.fillMaxWidth().testTag("recovery-figure"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (name == CLOSING) {
            FigureChoices(listOf("猫牛式", "婴儿式"), if (child) 1 else 0, "close") { child = it == 1 }
            Text("只切换示意图。两项共用原收尾时间，自行换项。", color = C.Ink2, fontSize = 13.sp)
        }
        key(name, side, child) { FigurePlayer(art, side) }
    }
}

/** 原件、时段、实收部分与资格由宿主核准。只显示当前状态对应的离线图。 */
@Composable
internal fun GuideFigure(
    scope: String, name: String, side: Int = 0, still: Boolean = false, enabled: Boolean = true,
    beforePlay: () -> Boolean = { true }, stopKey: Any? = null,
) {
    if (!enabled) return
    val guide = remember(scope, name, side, still) { guideDrawing(scope, name, side, still) } ?: return
    if (still) {
        val hold = guide.hold ?: return
        Column(Modifier.fillMaxWidth().testTag("recovery-figure-still")) {
            FigureCanvas(guide.panels.single(), hold, 0)
            Text("保持姿势 · 静态示意", color = C.Ink2, fontSize = 13.sp)
        }
        return
    }
    key(scope, name, side) {
        var index by remember { mutableIntStateOf(0) }
        val art = guide.panels[index]
        Column(Modifier.fillMaxWidth().testTag("recovery-figure"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            if (guide.panels.size > 1) {
                val closing = name == CLOSING
                FigureChoices(guide.panels.map { it.name }, index, if (closing) "close" else "wrist") {
                    if (beforePlay()) index = it
                }
                Text(if (closing) "只切换示意图。两项共用原收尾时间，自行换项。"
                    else "先看指尖朝前。适应后再按原文查看另一种姿势，不增加计时。",
                    color = C.Ink2, fontSize = 13.sp)
            }
            key(art.name) { FigurePlayer(art, side, scope, beforePlay, stopKey) }
        }
    }
}

@Composable
private fun FigureCanvas(art: RecoveryDrawing, frame: Int, view: Int) {
    val desc = if (view == 0) art.views.joinToString("、") else art.views[view - 1]
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        Canvas(
            Modifier.widthIn(max = if (view == 0) 460.dp else 260.dp).fillMaxWidth()
                .aspectRatio(art.viewWidth(view) / art.viewHeight())
                .background(Color(0xfff9fafb), RoundedCornerShape(10.dp))
                .testTag("recovery-figure-canvas").semantics { contentDescription = titleOf(art.name) + " · " + desc },
        ) { drawFigure(art, frame, view) }
        if (view == 0) Row {
            art.views.forEach {
                Text(it, Modifier.weight(1f), textAlign = TextAlign.Center, fontSize = 13.sp, color = C.Ink2)
            }
        }
    }
}

@Composable
private fun FigurePlayer(
    art: RecoveryDrawing, side: Int, scope: String? = null,
    beforePlay: () -> Boolean = { true }, stopKey: Any? = null,
) {
    var view by remember { mutableIntStateOf(0) }
    var frame by remember { mutableIntStateOf(0) }
    var playing by remember(stopKey) { mutableStateOf(false) }
    val focused = LocalWindowInfo.current.isWindowFocused
    val last = art.frames - 1
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { playing = false }
    LaunchedEffect(playing, focused, stopKey) {
        if (!focused) playing = false
        while (playing && frame < last) {
            delay(art.ms.toLong() / last)
            if (playing) frame++
        }
        playing = false
    }
    val label = if (scope == "preview" || scope == "warmup" || scope == "standing") {
        titleOf(art.name) + " · 按原文查看"
    } else if (art.sided) {
        when (side) {
            1 -> "第一侧 · 图仅示原例，按原文辨侧"
            2 -> "换另一侧 · 图仅示原例，以本侧文字为准"
            else -> "两侧都做 · 图仅示原例，按原文辨侧"
        }
    } else "不分侧"
    Text(label, color = C.AccentStrong, fontSize = 14.sp)
    FigureCanvas(art, frame, view)
    fun seek(value: Int) {
        playing = false
        if (focused && beforePlay()) frame = value.coerceIn(0, last)
    }
    FigureChoices(listOf("双图") + art.views, view, "view") { playing = false; view = it }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        TextButton(
            onClick = {
                if (playing) playing = false
                else if (beforePlay()) {
                    if (frame == last) frame = 0
                    playing = true
                }
            },
            modifier = Modifier.testTag("recovery-figure-play"), enabled = focused, contentPadding = PaddingValues(2.dp),
        ) { Text(if (playing) "暂停图示" else if (scope == null) "播放图示" else "看示范", color = C.AccentStrong) }
        Slider(value = frame.toFloat(), onValueChange = { seek(it.roundToInt()) },
            valueRange = 0f..last.toFloat(), modifier = Modifier.weight(1f).testTag("recovery-figure-seek")
                .semantics { contentDescription = "拖动查看动作图示" })
        TextButton(onClick = { seek(0) }, modifier = Modifier.testTag("recovery-figure-reset"),
            contentPadding = PaddingValues(2.dp)) {
            Text("回首帧", color = C.AccentStrong)
        }
    }
    if (art.name == "ytw") {
        FigureChoices(listOf("看 Y", "看 T", "看 W"), letterFrames.indexOf(frame), "letter") { seek(letterFrames[it]) }
    }
    Text(art.caption(side), color = C.Ink, fontSize = 14.sp)
    if (scope != null && art.name == "猫牛式") {
        Text("图示为往复示例。起始姿势和呼吸按原文，不跟首帧起拍。", color = C.Ink2, fontSize = 13.sp)
    }
    Text("两幅图是同一动作的不同视角。首帧可能已在保持。图示不计时，手空且稳住后再操作。",
        color = C.Ink2, fontSize = 13.sp)
}
