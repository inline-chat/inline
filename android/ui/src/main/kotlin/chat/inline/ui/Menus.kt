package chat.inline.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.MutableTransitionState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.rememberTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.withTimeoutOrNull

/** One thing in a menu. [apart]: a line before it. */
class Choice(val title: String, val icon: Icons? = null, val danger: Boolean = false, val chosen: Boolean = false, val apart: Boolean = false, val onTap: () -> Unit)

/** The list of a menu, for wherever it is shown. */
@Composable
fun Choices(all: List<Choice>, modifier: Modifier = Modifier, onChosen: () -> Unit) {
    val colors = Inline.colors
    Column(modifier.widthIn(200.dp, 290.dp).width(IntrinsicSize.Max).floating(Shapes.menu).clip(Shapes.menu).verticalScroll(rememberScrollState()).padding(vertical = 7.dp)) {
        for (one in all) {
            if (one.apart) Box(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 5.dp).height(0.7.dp).background(colors.line))
            Row(Modifier.fillMaxWidth().then(if (one.chosen) Modifier.semantics { selected = true } else Modifier).tap(Shapes.button, inset = 7.dp) { onChosen(); one.onTap() }.defaultMinSize(minHeight = 44.dp).padding(horizontal = 18.dp, vertical = 8.dp), Arrangement.spacedBy(13.dp), Alignment.CenterVertically) {
                val color = if (one.danger) colors.danger else colors.text
                one.icon?.let { Icon(it, null, size = 21.dp, color = color) }
                Text(one.title, Modifier.weight(1f), color = color, lines = 1)
                if (one.chosen) Icon(Icons.Check, null, size = 18.dp, color = colors.accent)
            }
        }
    }
}

/** Opens out of what it is placed in, above or below it, wherever there is room. */
@Composable
fun Menu(open: Boolean, onClose: () -> Unit, choices: List<Choice>, header: (@Composable () -> Unit)? = null) {
    val state = remember { MutableTransitionState(false) }; state.targetState = open
    if (!state.currentState && !state.targetState && state.isIdle) return
    var from by remember { mutableStateOf(TransformOrigin(1f, 0f)) }; val shown by rememberTransition(state, "menu").animateFloat({ if (targetState) spring(0.8f, 700f) else spring(1f, 1400f) }, "shown") { if (it) 1f else 0f }
    val place = remember { Beside { from = it } }
    Popup(place, onClose, PopupProperties(focusable = true)) {
        Box(Modifier.graphicsLayer { alpha = shown.coerceIn(0f, 1f); scaleX = 0.7f + 0.3f * shown; scaleY = scaleX; transformOrigin = from; clip = false }.padding(horizontal = 12.dp, vertical = 8.dp)) { Column(Modifier, Arrangement.spacedBy(8.dp)) { header?.invoke(); Choices(choices, onChosen = onClose) } }
    }
}

private class Beside(private val from: (TransformOrigin) -> Unit) : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset {
        val right = anchorBounds.center.x > windowSize.width / 2; val below = anchorBounds.bottom + popupContentSize.height <= windowSize.height || anchorBounds.top < popupContentSize.height
        from(TransformOrigin(if (right) 0.95f else 0.05f, if (below) 0f else 1f))
        val x = if (right) anchorBounds.right - popupContentSize.width else anchorBounds.left
        return IntOffset(x.coerceIn(0, maxOf(0, windowSize.width - popupContentSize.width)), (if (below) anchorBounds.bottom else anchorBounds.top - popupContentSize.height).coerceIn(0, maxOf(0, windowSize.height - popupContentSize.height)))
    }
}

/** Asks before something that can't be taken back. Without [no] it only says something. */
@Composable
fun Question(title: String?, text: String?, yes: String, no: String?, danger: Boolean = true, onNo: () -> Unit, onYes: () -> Unit) = Dialog(onNo) {
    Column(Modifier.widthIn(max = 340.dp).fillMaxWidth().background(if (Inline.colors.dark) Inline.colors.card else Color.White, Shapes.menu).padding(20.dp), Arrangement.spacedBy(6.dp)) {
        // A bot can say more than fits, and its buttons stay in sight all the same.
        Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()), Arrangement.spacedBy(6.dp)) { title?.let { Text(it, style = Type.title) }; text?.let { Text(it, color = Inline.colors.quiet) } }
        Row(Modifier.fillMaxWidth().padding(top = 12.dp), Arrangement.spacedBy(4.dp, Alignment.End)) { no?.let { TextButton(it, color = Inline.colors.text, onTap = onNo) }; TextButton(yes, color = if (danger) Inline.colors.danger else Inline.colors.accent, onTap = onYes) }
    }
}

/** Says briefly what just happened, and can offer to take it back. One at a time, the newest one. */
class Notices {
    internal class Notice(val text: String, val undo: String?) { val answer = CompletableDeferred<Boolean>() }
    internal var now by mutableStateOf<Notice?>(null)

    /** True if [undo] was tapped. */
    suspend fun show(text: String, undo: String? = null): Boolean {
        val new = Notice(text, undo); now?.answer?.complete(false); now = new
        try { return withTimeoutOrNull(if (undo != null) 5_000 else 2_800) { new.answer.await() } ?: false } finally { if (now === new) now = null }
    }
}

@Composable
fun NoticePlace(notices: Notices, modifier: Modifier = Modifier) {
    var last by remember { mutableStateOf<Notices.Notice?>(null) }; val now = notices.now; if (now != null) last = now
    val shown = remember { Animatable(0f) }; LaunchedEffect(now) { shown.animateTo(if (now != null) 1f else 0f, if (now != null) spring(0.85f, 600f) else tween(160)) }
    val notice = last ?: return
    if (now == null && shown.value == 0f) return
    val dark = Inline.colors.dark
    Row(
        modifier.graphicsLayer { alpha = shown.value; translationY = (1 - shown.value) * 24.dp.toPx() }.widthIn(max = 420.dp).background(if (dark) Color(0xFF3A3A3C) else Color(0xF21C1C1E), Shapes.field).defaultMinSize(minHeight = 44.dp).padding(start = 18.dp, end = if (notice.undo == null) 18.dp else 4.dp),
        Arrangement.spacedBy(6.dp), Alignment.CenterVertically,
    ) { Text(notice.text, Modifier.weight(1f, fill = false).semantics { liveRegion = LiveRegionMode.Polite }.padding(vertical = 10.dp), Type.small, Color.White, 2); notice.undo?.let { TextButton(it, color = Color(0xFF5AC8FA)) { notice.answer.complete(true) } } }
}

/** What lies under something that is shown above everything. A tap on it closes that. */
@Composable
fun Scrim(shown: () -> Float, onTap: () -> Unit) = Box(Modifier.fillMaxSize().graphicsLayer { alpha = shown() }.background(Color.Black.copy(alpha = if (Inline.colors.dark) 0.55f else 0.28f)).clickable(remember { MutableInteractionSource() }, null, onClick = onTap))
