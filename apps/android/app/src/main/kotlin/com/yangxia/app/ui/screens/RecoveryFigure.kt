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
    val width: Float = 0f, val dash: Boolean = false,
)

@Serializable
internal data class RecoveryDrawing(
    val name: String, val views: List<String>, val sided: Boolean, val hint: String, val second: String?,
    val frames: Int, val ms: Int, val tracks: List<FloatArray>, val shapes: List<RecoveryShape>,
) {
    fun at(index: Int, frame: Int) = tracks[index].let { it[if (it.size == 1) 0 else frame] }
    fun caption(side: Int) = if (side == 2 && second != null) second else hint

    fun valid() = views.size == 2 && frames > 1 && ms > 0 && shapes.isNotEmpty() &&
        tracks.all { it.size == 1 || it.size == frames } &&
        shapes.all { shape ->
            shape.coords.all { it in tracks.indices } && when (shape.kind) {
                "circle" -> shape.coords.size == 3
                "line", "rect", "ellipse" -> shape.coords.size == 4
                "polyline" -> shape.coords.size >= 4 && shape.coords.size % 2 == 0
                else -> false
            }
        }
}

private val recoveryDrawings: List<RecoveryDrawing> by lazy {
    try {
        val raw = RecoveryDrawing::class.java.getResourceAsStream("/recovery-figures.json")
            ?.bufferedReader()?.use { it.readText() } ?: return@lazy emptyList()
        Json.decodeFromString<List<RecoveryDrawing>>(raw).filter { it.valid() }
    } catch (_: Exception) {
        emptyList()
    }
}

internal fun recoveryDrawing(
    name: String, side: Int, alternative: Boolean = false, enabled: Boolean = true, child: Boolean = false,
): RecoveryDrawing? {
    if (!enabled || alternative || side !in 0..2 || name == "猫牛式") return null
    val key = if (name == CLOSING) (if (child) "婴儿式" else "猫牛式") else name
    return recoveryDrawings.singleOrNull { it.name == key && (it.sided || side == 0) }
}

private fun ink(value: Int) = Color(value or 0xff000000.toInt())

private fun DrawScope.drawFigure(art: RecoveryDrawing, frame: Int, view: Int) {
    val width = if (view == 0) 420f else 203f
    val left = when (view) { 1 -> 6f; 2 -> 211f; else -> 0f }
    val ratio = minOf(size.width / width, size.height / 186f)
    withTransform({
        clipRect()
        translate((size.width - width * ratio) / 2, (size.height - 186f * ratio) / 2)
        scale(ratio, ratio, pivot = Offset.Zero)
        translate(-left, -30f)
    }) {
        for (shape in art.shapes) {
            fun at(i: Int) = art.at(shape.coords[i], frame)
            val origin = Offset(at(0), at(1))
            shape.fill?.let { fill ->
                when (shape.kind) {
                    "rect" -> drawRect(ink(fill), origin, Size(at(2), at(3)))
                    "ellipse" -> drawOval(ink(fill), origin - Offset(at(2), at(3)), Size(2 * at(2), 2 * at(3)))
                    "circle" -> drawCircle(ink(fill), at(2), origin)
                }
            }
            shape.stroke?.let { stroke ->
                when (shape.kind) {
                    "line" -> drawLine(ink(stroke), origin, Offset(at(2), at(3)), strokeWidth = shape.width,
                        pathEffect = if (shape.dash) PathEffect.dashPathEffect(floatArrayOf(4f, 4f)) else null)
                    "circle" -> drawCircle(ink(stroke), at(2), origin, style = Stroke(shape.width))
                    "polyline" -> {
                        val line = Path().apply {
                            moveTo(origin.x, origin.y)
                            for (i in 2 until shape.coords.size step 2) lineTo(at(i), at(i + 1))
                        }
                        drawPath(line, ink(stroke),
                            style = Stroke(shape.width, cap = StrokeCap.Round, join = StrokeJoin.Round))
                    }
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

@Composable
private fun FigurePlayer(art: RecoveryDrawing, side: Int) {
    var view by remember { mutableIntStateOf(0) }
    var frame by remember { mutableIntStateOf(0) }
    var playing by remember { mutableStateOf(false) }
    val focused = LocalWindowInfo.current.isWindowFocused
    val last = art.frames - 1
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) { playing = false }
    LaunchedEffect(playing, focused) {
        if (!focused) playing = false
        while (playing && frame < last) {
            delay(art.ms.toLong() / last)
            if (playing) frame++
        }
        playing = false
    }
    val label = if (art.sided) {
        when (side) {
            1 -> "第一侧 · 图仅示原例，按原文辨侧"
            2 -> "换另一侧 · 图仅示原例，以本侧文字为准"
            else -> "两侧都做 · 图仅示原例，按原文辨侧"
        }
    } else "不分侧"
    Text(label, color = C.AccentStrong, fontSize = 14.sp)
    val desc = if (view == 0) art.views.joinToString("、") else art.views[view - 1]
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
        Canvas(
            Modifier.widthIn(max = if (view == 0) 460.dp else 260.dp).fillMaxWidth()
                .aspectRatio((if (view == 0) 420f else 203f) / 186f)
                .background(Color(0xfff9fafb), RoundedCornerShape(10.dp))
                .testTag("recovery-figure-canvas").semantics { contentDescription = art.name + " · " + desc },
        ) { drawFigure(art, frame, view) }
        if (view == 0) Row {
            art.views.forEach {
                Text(it, Modifier.weight(1f), textAlign = TextAlign.Center, fontSize = 13.sp, color = C.Ink2)
            }
        }
    }
    FigureChoices(listOf("双图") + art.views, view, "view") { playing = false; view = it }
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        TextButton(
            onClick = { if (frame == last) frame = 0; playing = !playing },
            modifier = Modifier.testTag("recovery-figure-play"), enabled = focused, contentPadding = PaddingValues(2.dp),
        ) { Text(if (playing) "暂停图示" else "播放图示", color = C.AccentStrong) }
        Slider(value = frame.toFloat(), onValueChange = { playing = false; frame = it.roundToInt() },
            valueRange = 0f..last.toFloat(), modifier = Modifier.weight(1f).testTag("recovery-figure-seek")
                .semantics { contentDescription = "拖动查看动作图示" })
        TextButton(onClick = { playing = false; frame = 0 }, modifier = Modifier.testTag("recovery-figure-reset"),
            contentPadding = PaddingValues(2.dp)) {
            Text("回首帧", color = C.AccentStrong)
        }
    }
    Text(art.caption(side), color = C.Ink, fontSize = 14.sp)
    Text("两幅图是同一动作的不同视角。首帧可能已在保持。图示不计时，手空且稳住后再操作。",
        color = C.Ink2, fontSize = 13.sp)
}
