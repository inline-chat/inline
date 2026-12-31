package chat.inline.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.IndicationNodeFactory
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.InteractionSource
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.PressInteraction
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawOutline
import androidx.compose.ui.graphics.drawscope.ContentDrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.node.DelegatableNode
import androidx.compose.ui.node.DrawModifierNode
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/** The words say which way they are read, and the phone's language says on which side they stand. */
@Composable
private fun side(align: TextAlign) = if (align != TextAlign.Unspecified) align else if (LocalLayoutDirection.current == LayoutDirection.Rtl) TextAlign.Right else TextAlign.Left

@Composable
fun Text(text: String, modifier: Modifier = Modifier, style: TextStyle = Type.body, color: Color = Inline.colors.text, lines: Int = Int.MAX_VALUE, align: TextAlign = TextAlign.Unspecified) =
    BasicText(text, modifier, style.copy(color = color, textAlign = side(align)), overflow = TextOverflow.Ellipsis, maxLines = lines)

@Composable
fun Text(text: AnnotatedString, modifier: Modifier = Modifier, style: TextStyle = Type.body, color: Color = Inline.colors.text, lines: Int = Int.MAX_VALUE, align: TextAlign = TextAlign.Unspecified) =
    BasicText(text, modifier, style.copy(color = color, textAlign = side(align)), overflow = TextOverflow.Ellipsis, maxLines = lines)

/** Something to tap. What a finger is on turns a little grey, in [shape], and [inset] keeps that away from the edges. */
@Composable
fun Modifier.tap(shape: Shape = RectangleShape, inset: Dp = 0.dp, enabled: Boolean = true, role: Role? = Role.Button, label: String? = null, onLong: (() -> Unit)? = null, onLongLabel: String? = null, onTap: () -> Unit): Modifier {
    val color = Inline.colors.press; val source = remember { MutableInteractionSource() }
    return combinedClickable(source, remember(color, shape, inset) { Press(color, shape, inset) }, enabled, label, role, onLongLabel, onLong, onClick = onTap)
}

/** The same for what is on or off. */
@Composable
internal fun Modifier.turn(on: Boolean, onChange: (Boolean) -> Unit): Modifier {
    val color = Inline.colors.press; val source = remember { MutableInteractionSource() }
    return toggleable(on, source, remember(color) { Press(color, RectangleShape, 0.dp) }, role = Role.Switch, onValueChange = onChange)
}

private data class Press(val color: Color, val shape: Shape, val inset: Dp) : IndicationNodeFactory {
    override fun create(interactionSource: InteractionSource): DelegatableNode = Node(interactionSource)

    private inner class Node(private val source: InteractionSource) : Modifier.Node(), DrawModifierNode {
        private val shown = Animatable(0f)
        override fun onAttach() {
            coroutineScope.launch {
                source.interactions.collect { when (it) {
                    is PressInteraction.Press -> launch { shown.animateTo(1f, tween(60)) }
                    is PressInteraction.Release, is PressInteraction.Cancel -> launch { shown.animateTo(0f, tween(220)) }
                } }
            }
        }
        override fun ContentDrawScope.draw() {
            val by = inset.toPx()
            if (shown.value > 0f) translate(by, 0f) { drawOutline(shape.createOutline(Size(size.width - 2 * by, size.height), layoutDirection, this), color, alpha = shown.value) }
            drawContent()
        }
    }
}

/** What floats above a list: almost solid, with a thin edge and a soft shadow. (The iPhone has glass there, which costs an Android phone frames.) */
@Composable
fun Modifier.floating(shape: Shape = CircleShape): Modifier {
    val colors = Inline.colors
    return dropShadow(shape, Shadow(radius = 14.dp, color = Color.Black, offset = DpOffset(0.dp, 4.dp), alpha = if (colors.dark) 0.4f else 0.09f)).background(colors.raised, shape).border(0.7.dp, colors.edge, shape)
}

@Composable
fun Spinner(modifier: Modifier = Modifier, size: Dp = 18.dp, color: Color = Inline.colors.text) {
    val turn by rememberInfiniteTransition("spinner").animateFloat(0f, 360f, infiniteRepeatable(tween(900, easing = LinearEasing)), "turn")
    Canvas(modifier.size(size)) { val wide = 2.2.dp.toPx(); drawArc(color, turn, 280f, false, Offset(wide / 2, wide / 2), Size(this.size.width - wide, this.size.height - wide), style = Stroke(wide, cap = StrokeCap.Round)) }
}
