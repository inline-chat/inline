package chat.inline.android

import android.view.WindowInsetsController
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.util.lerp
import chat.inline.timeline.Held
import chat.inline.timeline.Picture
import chat.inline.timeline.Row as MessageRow
import chat.inline.ui.Choice
import chat.inline.ui.Choices
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.LocalPictures
import chat.inline.ui.RoundButton
import chat.inline.ui.Scrim
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.Type
import chat.inline.ui.floating
import chat.inline.ui.tap
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** A message lifted out of the chat, with emoji to answer it by above it and what else can be done below. */
@Composable
fun MessageMenu(held: Held, choices: List<Choice>, onMore: () -> Unit, onEmoji: (String, Boolean) -> Unit, onClosed: () -> Unit) {
    val shown = remember { Animatable(0f) }; var closing by remember { mutableStateOf(false) }; val row = held.row; val emoji = row.id > 0
    LaunchedEffect(closing) { if (!closing) shown.animateTo(1f, spring(0.86f, 480f)) else { shown.animateTo(0f, spring(1f, 1_000f)); onClosed() } }
    BackHandler { closing = true }
    val head = WindowInsets.statusBars.union(WindowInsets.displayCutout); val foot = WindowInsets.ime.union(WindowInsets.navigationBars)
    Scrim({ shown.value.coerceIn(0f, 1f) }) { closing = true }
    Layout({
        Canvas(Modifier) { clipRect { drawIntoCanvas { held.draw(it.nativeCanvas) } } }
        Choices(choices) { closing = true }
        if (emoji) EmojiBar(row, { closing = true; onMore() }) { sign, on -> closing = true; onEmoji(sign, on) }
    }, Modifier.fillMaxSize()) { parts, room ->
        val gap = 8.dp.roundToPx(); val top = head.getTop(this) + gap; val bottom = room.maxHeight - foot.getBottom(this) - gap; val loose = Constraints(maxWidth = max(0, room.maxWidth - 2 * gap), maxHeight = max(0, bottom - top))
        val bar = parts.getOrNull(2)?.measure(loose); val above = bar?.let { it.height + gap } ?: 0; val menu = parts[1].measure(loose.copy(maxHeight = max(0, bottom - top - above - 60.dp.roundToPx()))); val below = menu.height + gap
        // One that is longer than what is left shows as much as fits.
        val place = held.place; val high = min(place.height.roundToInt(), max(0, bottom - top - above - below)); val to = place.top.coerceIn((top + above).toFloat(), max(top + above, bottom - below - high).toFloat())
        val on = shown.value; val message = parts[0].measure(Constraints.fixed(place.width.roundToInt(), lerp(place.height, high.toFloat(), on.coerceIn(0f, 1f)).roundToInt()))
        val right = row.out != (layoutDirection == LayoutDirection.Rtl)
        fun side(width: Int) = (if (right) place.right.roundToInt() - width else place.left.roundToInt()).coerceIn(gap, max(gap, room.maxWidth - gap - width))
        layout(room.maxWidth, room.maxHeight) {
            val y = lerp(place.top, to, on); message.place(place.left.roundToInt(), y.roundToInt())
            fun part(it: androidx.compose.ui.layout.Placeable, y: Int, from: Float) = it.placeWithLayer(side(it.width), y) { alpha = on.coerceIn(0f, 1f); scaleX = lerp(0.6f, 1f, on); scaleY = scaleX; transformOrigin = TransformOrigin(if (right) 0.9f else 0.1f, from) }
            bar?.let { part(it, y.roundToInt() - above, 1f) }
            part(menu, y.roundToInt() + message.height + gap, 0f)
        }
    }
}

/** The ones that are used most first, and more of them behind the edge. */
private val EMOJI = listOf("👍", "❤️", "😂", "🔥", "🎉", "👀", "🙏", "✅", "😮", "😢", "👏", "💯", "🚀", "🤔", "👎", "😍", "😅", "🙌", "👌", "💪", "🤯", "😭", "☕", "🐛")

@Composable
private fun EmojiBar(row: MessageRow, onMore: () -> Unit, onEmoji: (String, Boolean) -> Unit) {
    val words = LocalWords.current
    val mine = row.reactions.filter { it.mine }.mapTo(HashSet()) { it.emoji }; val all = remember(row) { (row.reactions.map { it.emoji } + EMOJI).distinct() }
    Row(Modifier.widthIn(max = 330.dp).floating().clip(CircleShape).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) { Row(Modifier.weight(1f, fill = false).horizontalScroll(rememberScrollState()).padding(4.dp)) {
        for (one in all) Box(Modifier.size(44.dp).background(if (one in mine) Inline.colors.accent.copy(alpha = 0.18f) else Color.Transparent, CircleShape).tap(CircleShape) { onEmoji(one, one !in mine) }.semantics { selected = one in mine }, Alignment.Center) { Text(one, style = Type.title.copy(fontSize = 25.sp, lineHeight = 30.sp)) }
    }; Box(Modifier.size(44.dp).tap(CircleShape, onTap = onMore).semantics { contentDescription = words[R.string.more_emoji] }, Alignment.Center) { Icon(Icons.Plus, null, size = 22.dp, color = Inline.colors.quiet) } }
}
