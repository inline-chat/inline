package chat.inline.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.NumberFormat

/** The one thing to do on a screen, over its whole width. */
@Composable
fun MainButton(text: String, modifier: Modifier = Modifier, enabled: Boolean = true, busy: Boolean = false, onTap: () -> Unit) {
    val colors = Inline.colors; val on = enabled || busy
    Box(modifier.fillMaxWidth().height(52.dp).background(if (on) colors.accent else colors.fill, CircleShape).tap(CircleShape, enabled = enabled && !busy, onTap = onTap), Alignment.Center) {
        if (busy) Spinner(color = Color.White) else Text(text, style = Type.name, color = if (on) Color.White else colors.faint)
    }
}

/** Another way to go on, in words only. */
@Composable
fun TextButton(text: String, modifier: Modifier = Modifier, enabled: Boolean = true, color: Color = Inline.colors.accent, onTap: () -> Unit) =
    Box(modifier.defaultMinSize(48.dp, 44.dp).tap(CircleShape, enabled = enabled, onTap = onTap).padding(horizontal = 14.dp, vertical = 10.dp), Alignment.Center) { Text(text, style = Type.name, color = if (enabled) color else Inline.colors.faint, lines = 1) }

/** Floats in the corners of a screen. A finger needs 48, so it takes that much, also where it is drawn smaller. */
@Composable
fun RoundButton(icon: Icons, label: String, modifier: Modifier = Modifier, size: Dp = 44.dp, iconSize: Dp = 22.dp, color: Color = Inline.colors.text, onLong: (() -> Unit)? = null, onTap: () -> Unit) =
    Box(modifier.size(size).floating().tap(CircleShape, label = null, onLong = onLong, onTap = onTap).semantics { contentDescription = label }, Alignment.Center) { Icon(icon, null, size = iconSize, color = color) }

/** A number on something: how many are new. */
@Composable
fun Badge(count: Int, modifier: Modifier = Modifier, color: Color = Inline.colors.accent) =
    Box(modifier.defaultMinSize(18.dp, 18.dp).background(color, CircleShape).padding(horizontal = 5.dp), Alignment.Center) { Text(remember(count) { NumberFormat.getIntegerInstance().format(minOf(count, 999)) + if (count > 999) "+" else "" }, style = Type.tiny.copy(fontSize = 11.sp, fontWeight = FontWeight.SemiBold), color = Color.White, lines = 1) }
