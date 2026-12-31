package chat.inline.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import kotlin.math.abs

/** What a swipe over a row does. [leaves]: the row is gone after it, so it goes out all the way. */
class Swipe(val icon: Icons, val title: String, val color: Color, val leaves: Boolean = false, val onDone: () -> Unit)

/** A row that can be swiped to either side for one thing each. It counts from [FAR] on, which can be felt, and as long as it isn't there yet it can go back. */
@Composable
fun SwipeRow(right: Swipe?, left: Swipe?, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val scope = rememberCoroutineScope(); val touch = LocalHapticFeedback.current; val colors = Inline.colors; val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val gone = remember { Animatable(0f) }; var drag by remember { mutableFloatStateOf(0f) }; var width by remember { mutableIntStateOf(1) }; var far by remember { mutableFloatStateOf(0f) }
    fun way(x: Float) = if (x == 0f) null else if ((x > 0) != rtl) right else left
    val state = rememberDraggableState { by ->
        val new = drag + by; drag = if (way(new) == null) 0f else new
        val now = if (abs(drag) > FAR * width) 1f else 0f
        if (now != far) { far = now; touch.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate) }
        scope.launch { gone.snapTo(drag) }
    }
    Box(modifier.fillMaxWidth().onSizeChanged { width = it.width }.draggable(state, Orientation.Horizontal, enabled = right != null || left != null, onDragStarted = { drag = gone.value; far = 0f }, onDragStopped = {
        val swipe = way(drag)?.takeIf { far == 1f }; val to = if (swipe?.leaves == true) if (drag > 0) width.toFloat() else -width.toFloat() else 0f; far = 0f; drag = 0f
        if (swipe != null && !swipe.leaves) swipe.onDone()
        gone.animateTo(to, spring(1f, 555f)); if (swipe?.leaves == true) { swipe.onDone(); gone.snapTo(0f) }
    })) {
        val shown = way(gone.value)
        if (shown != null) Box(Modifier.matchParentSize().drawBehind { val x = gone.value; drawRect(shown.color, Offset(if (x > 0) 0f else size.width + x, 0f), Size(abs(x), size.height)) }, if (gone.value > 0) AbsoluteAlignment.CenterLeft else AbsoluteAlignment.CenterRight) {
            Icon(shown.icon, null, Modifier.padding(horizontal = 26.dp).graphicsLayer { val on = (abs(gone.value) / (FAR * width)).coerceIn(0f, 1f); alpha = on; scaleX = 0.6f + 0.4f * on; scaleY = scaleX }, color = Color.White)
        }
        // Its own background, or the color behind would show through.
        Box(Modifier.graphicsLayer { translationX = gone.value }.background(if (shown != null) colors.background else Color.Transparent)) { content() }
    }
}

private const val FAR = 0.27f
