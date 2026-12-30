package chat.inline.ui

import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Above a part of a list, such as "Yesterday". */
@Composable
fun SectionTitle(text: String, modifier: Modifier = Modifier) = Text(text, modifier.fillMaxWidth().semantics { heading() }.padding(start = 24.dp, end = 24.dp, top = 10.dp, bottom = 4.dp), Type.name.copy(fontSize = 15.sp, fontWeight = FontWeight.SemiBold), Inline.colors.quiet, 1)

/** Thin, at the lower edge, from [start] on. */
@Composable
fun Modifier.lineBelow(start: Dp, show: Boolean = true): Modifier {
    val color = Inline.colors.line
    return if (!show) this else drawBehind { val thick = 0.6.dp.toPx(); drawLine(color, Offset(start.toPx(), size.height - thick / 2), Offset(size.width, size.height - thick / 2), thick) }
}

/** A person or a chat with a face, a name and a line under it. */
@Composable
fun FaceRow(face: Face, title: String, modifier: Modifier = Modifier, under: String? = null, size: Dp = 40.dp, side: Dp = 16.dp, line: Boolean = false, onLong: (() -> Unit)? = null, onTap: (() -> Unit)? = null, end: @Composable RowScope.() -> Unit = {}) {
    Row(
        modifier.fillMaxWidth().then(if (onTap != null) Modifier.tap(onLong = onLong, onTap = onTap) else Modifier).lineBelow(side + size + 12.dp, line).padding(horizontal = side, vertical = 9.dp),
        Arrangement.spacedBy(12.dp), Alignment.CenterVertically,
    ) {
        Avatar(face, size)
        Column(Modifier.weight(1f)) { Text(title, style = Type.name, lines = 1); if (!under.isNullOrEmpty()) Text(under, style = Type.small, color = Inline.colors.quiet, lines = 1) }
        end()
    }
}

/** Rows that belong together, on a card. */
@Composable
fun Card(modifier: Modifier = Modifier, title: String? = null, note: String? = null, content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
        title?.let { Text(it, Modifier.semantics { heading() }.padding(start = 16.dp, bottom = 7.dp), Type.small.copy(fontWeight = FontWeight.Medium), Inline.colors.quiet, 1) }
        Column(Modifier.fillMaxWidth().clip(Shapes.card).background(Inline.colors.card), content = content)
        note?.let { Text(it, Modifier.padding(horizontal = 16.dp, vertical = 7.dp), Type.small.copy(fontSize = 13.sp), Inline.colors.quiet) }
    }
}

/** Colors of the small tiles in the settings, by what the row is about. */
object Tile { val Blue = Color(0xFF0A84FF); val Grey = Color(0xFF8E8E93); val Red = Color(0xFFFF3B30); val Green = Color(0xFF34C759); val Purple = Color(0xFFAF52DE); val Orange = Color(0xFFFF9500); val Indigo = Color(0xFF5856D6) }

@Composable
fun IconTile(icon: Icons, color: Color) = Box(Modifier.size(28.dp).background(color, RoundedCornerShape(8.dp)), Alignment.Center) { Icon(icon, null, size = 18.dp, color = Color.White) }

/** One line of a card. [value]: how it is now. */
@Composable
fun CardRow(
    title: String, modifier: Modifier = Modifier, icon: (@Composable () -> Unit)? = null, under: String? = null, value: String? = null, color: Color = Inline.colors.text, more: Boolean = false, last: Boolean = false,
    enabled: Boolean = true, lines: Int = 1, onLong: (() -> Unit)? = null, onTap: (() -> Unit)? = null, end: @Composable RowScope.() -> Unit = {},
) {
    val colors = Inline.colors
    Row(
        modifier.fillMaxWidth().then(if (onTap != null) Modifier.tap(enabled = enabled, onLong = onLong, onTap = onTap) else Modifier).lineBelow(if (icon == null) 16.dp else 56.dp, !last).defaultMinSize(minHeight = 50.dp).padding(horizontal = 16.dp, vertical = 9.dp),
        Arrangement.spacedBy(12.dp), Alignment.CenterVertically,
    ) {
        icon?.invoke()
        Column(Modifier.weight(1f)) { Text(title, color = color, lines = lines); if (!under.isNullOrEmpty()) Text(under, style = Type.small, color = colors.quiet) }
        value?.let { Text(it, Modifier.widthIn(max = 180.dp), color = colors.quiet, lines = 1) }
        end()
        if (more) Icon(Icons.Next, null, size = 18.dp, color = colors.faint)
    }
}

@Composable
fun SwitchRow(title: String, on: Boolean, modifier: Modifier = Modifier, icon: (@Composable () -> Unit)? = null, under: String? = null, last: Boolean = false, lines: Int = 1, onChange: (Boolean) -> Unit) =
    CardRow(title, modifier.turn(on, onChange), icon, under, last = last, lines = lines) { Switch(on) }

/** The row that it is in takes the taps. */
@Composable
private fun Switch(on: Boolean) {
    val at by animateFloatAsState(if (on) 1f else 0f, spring(1f, 900f), label = "switch"); val colors = Inline.colors; val off = if (colors.dark) Color(0xFF39393D) else Color(0xFFE4E4E7)
    Canvas(Modifier.size(50.dp, 30.dp)) {
        val round = size.height / 2; val far = if (layoutDirection == LayoutDirection.Ltr) at else 1 - at; val middle = Offset(round + (size.width - 2 * round) * far, round)
        drawRoundRect(lerp(off, colors.accent, at), cornerRadius = CornerRadius(round))
        drawCircle(Color.Black.copy(alpha = 0.12f), round - 1.5.dp.toPx(), middle + Offset(0f, 0.8.dp.toPx())); drawCircle(Color.White, round - 2.dp.toPx(), middle)
    }
}

/** One of several that exclude each other. */
@Composable
fun ChoiceRow(title: String, chosen: Boolean, last: Boolean = false, onTap: () -> Unit) = CardRow(title, Modifier.semantics { selected = chosen }, last = last, onTap = onTap) { if (chosen) Icon(Icons.Check, null, size = 20.dp, color = Inline.colors.accent) }

/** What can be done with what a page is about, side by side. */
@Composable
fun ActionTile(icon: Icons, title: String, modifier: Modifier = Modifier, enabled: Boolean = true, onTap: () -> Unit) {
    val color = if (enabled) Inline.colors.accent else Inline.colors.faint
    Column(modifier.height(62.dp).background(Inline.colors.card, Shapes.button).tap(Shapes.button, enabled = enabled, onTap = onTap), Arrangement.spacedBy(3.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Icon(icon, null, size = 23.dp, color = color); Text(title, style = Type.tiny.copy(fontWeight = FontWeight.Medium), color = color, lines = 1)
    }
}

/** For a list with nothing in it. */
@Composable
fun Empty(icon: Icons, title: String, modifier: Modifier = Modifier, under: String? = null) =
    Column(modifier.padding(32.dp), Arrangement.spacedBy(6.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
        Icon(icon, null, size = 44.dp, color = Inline.colors.faint)
        Text(title, Modifier.padding(top = 6.dp), Type.name, align = androidx.compose.ui.text.style.TextAlign.Center)
        under?.let { Text(it, Modifier.width(260.dp), Type.small, Inline.colors.quiet, align = androidx.compose.ui.text.style.TextAlign.Center) }
    }
