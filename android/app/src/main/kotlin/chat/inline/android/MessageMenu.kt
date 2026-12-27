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
fun MessageMenu(held: Held, choices: List<Choice>, onEmoji: (String, Boolean) -> Unit, onClosed: () -> Unit) {
    val shown = remember { Animatable(0f) }; var closing by remember { mutableStateOf(false) }; val row = held.row; val emoji = row.id > 0
    LaunchedEffect(closing) { if (!closing) shown.animateTo(1f, spring(0.86f, 480f)) else { shown.animateTo(0f, spring(1f, 1_000f)); onClosed() } }
    BackHandler { closing = true }
    val head = WindowInsets.statusBars; val foot = WindowInsets.ime.union(WindowInsets.navigationBars)
    Scrim({ shown.value.coerceIn(0f, 1f) }) { closing = true }
    Layout({
        Canvas(Modifier) { clipRect { drawIntoCanvas { held.draw(it.nativeCanvas) } } }
        Choices(choices) { closing = true }
        if (emoji) EmojiBar(row) { sign, on -> closing = true; onEmoji(sign, on) }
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
private fun EmojiBar(row: MessageRow, onEmoji: (String, Boolean) -> Unit) {
    val mine = row.reactions.filter { it.mine }.mapTo(HashSet()) { it.emoji }; val all = remember(row) { (row.reactions.map { it.emoji } + EMOJI).distinct() }
    Row(Modifier.widthIn(max = 330.dp).floating().clip(CircleShape).horizontalScroll(rememberScrollState()).padding(4.dp)) {
        for (one in all) Box(Modifier.size(44.dp).background(if (one in mine) Inline.colors.accent.copy(alpha = 0.18f) else Color.Transparent, CircleShape).tap(CircleShape) { onEmoji(one, one !in mine) }.semantics { selected = one in mine }, Alignment.Center) { Text(one, style = Type.title.copy(fontSize = 25.sp, lineHeight = 30.sp)) }
    }
}

/** A photo over the whole screen. Two fingers make it larger, and pulling it away closes it. */
@Composable
fun PhotoView(picture: Picture, onClose: () -> Unit) {
    val words = LocalWords.current; val pictures = LocalPictures.current; val scope = rememberCoroutineScope(); val shown = remember { Animatable(0f) }; var closing by remember { mutableStateOf(false) }
    LaunchedEffect(closing) { if (!closing) shown.animateTo(1f, spring(1f, 700f)) else { shown.animateTo(0f, spring(1f, 900f)); onClose() } }
    BackHandler { closing = true }
    // The clock is on black now, whatever it is on otherwise.
    val window = LocalActivity.current?.window
    DisposableEffect(window) { val bars = window?.insetsController; val before = bars?.systemBarsAppearance; bars?.setSystemBarsAppearance(0, DARK_CLOCK); onDispose { if (before != null) bars.setSystemBarsAppearance(before, DARK_CLOCK) } }
    val large by produceState(pictures?.here(picture.source, LARGE), picture) { if (value == null) value = pictures?.get(picture.source, LARGE) }
    val image = large ?: pictures?.here(picture.source, 1) ?: pictures?.tiny(picture.source)
    var size by remember { mutableStateOf(Size.Zero) }; val zoom = remember { Animatable(1f) }; var at by remember { mutableStateOf(Offset.Zero) }; var pull by remember { mutableFloatStateOf(0f) }
    /** Its edges don't come further in than those of the screen. */
    fun hold(to: Offset, by: Float): Offset { val fit = min(size.width / picture.width, size.height / picture.height); val x = max(0f, (picture.width * fit * by - size.width) / 2); val y = max(0f, (picture.height * fit * by - size.height) / 2); return Offset(to.x.coerceIn(-x, x), to.y.coerceIn(-y, y)) }
    Box(Modifier.fillMaxSize().graphicsLayer { alpha = shown.value }.pointerInput(picture) {
        detectTapGestures(onDoubleTap = { on -> scope.launch { val from = zoom.value; val to = if (from > 1.05f) 1f else 2.5f; val start = at; val end = if (to == 1f) Offset.Zero else hold((Offset(size.width / 2, size.height / 2) - on) * (to - 1), to); zoom.animateTo(to, spring(1f, 500f)) { at = androidx.compose.ui.geometry.lerp(start, end, (value - from) / (to - from)) } } })
    }.pointerInput(picture) {
        awaitEachGesture {
            awaitFirstDown(false)
            while (true) {
                val event = awaitPointerEvent(); if (event.changes.none { it.pressed }) break
                val by = event.calculateZoom(); val pan = event.calculatePan()
                if (event.changes.size == 1 && zoom.value <= 1.01f) { pull += pan.y; if (abs(pull) > viewConfiguration.touchSlop) event.changes.forEach { if (it.positionChanged()) it.consume() } }
                else if (by != 1f || pan != Offset.Zero) {
                    val new = (zoom.value * by).coerceIn(1f, 6f); val middle = event.calculateCentroid(false) - Offset(size.width / 2, size.height / 2)
                    at = hold((at - middle) * (new / zoom.value) + middle + pan, new); scope.launch { zoom.snapTo(new) }; event.changes.forEach { if (it.positionChanged()) it.consume() }
                }
            }
            if (abs(pull) > 90.dp.toPx()) closing = true else if (pull != 0f) scope.launch { Animatable(pull).animateTo(0f, spring(1f, 700f)) { pull = value } }
        }
    }) {
        Canvas(Modifier.fillMaxSize()) { size = this.size; drawRect(Color.Black, alpha = (1 - abs(pull) / this.size.height * 1.6f).coerceIn(0f, 1f)) }
        if (image != null) Canvas(Modifier.fillMaxSize().semantics { contentDescription = picture.title }) {
            val fit = min(this.size.width / picture.width, this.size.height / picture.height) * zoom.value * lerp(0.92f, 1f, shown.value) * (1 - abs(pull) / this.size.height * 0.3f); val wide = picture.width * fit; val high = picture.height * fit
            drawImage(image.asImageBitmap(), dstOffset = IntOffset(((this.size.width - wide) / 2 + at.x).roundToInt(), ((this.size.height - high) / 2 + at.y + pull).roundToInt()), dstSize = IntSize(wide.roundToInt(), high.roundToInt()))
        }
        if (large == null) Spinner(Modifier.align(Alignment.Center), 26.dp, Color.White)
        RoundButton(Icons.Close, words[R.string.close], Modifier.statusBarsPadding().padding(12.dp)) { closing = true }
    }
}

private const val LARGE = 1_400
private const val DARK_CLOCK = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
