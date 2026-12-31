package chat.inline.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.LocalTextSelectionColors
import androidx.compose.foundation.text.selection.TextSelectionColors
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Inline's colors, the same as in the iPhone app. */
@Immutable class Colors(
    val dark: Boolean,
    /** What can be tapped, and what is new. */
    val accent: Color,
    val danger: Color,
    /** Behind lists and chats. */
    val background: Color,
    /** Behind cards, as in the settings, and the cards. */
    val ground: Color, val card: Color,
    val text: Color, val quiet: Color, val faint: Color,
    val line: Color,
    /** Fields, what is chosen, and what a finger is on. */
    val fill: Color, val press: Color,
    /** What floats over a chat: round buttons, the field for writing, menus. And its edge. */
    val raised: Color, val edge: Color,
    /** Bubbles, one's own and others', at the top of the screen and at the bottom. */
    val outgoing: Pair<Color, Color>, val incoming: Pair<Color, Color>, val failed: Color,
) {
    companion object {
        val Light = Colors(
            dark = false, accent = Color(0xFF0088FF), danger = Color(0xFFFF3B30), background = Color.White, ground = Color(0xFFF2F2F7), card = Color.White,
            text = Color.Black, quiet = Color(0x993C3C43), faint = Color(0x4D3C3C43), line = Color(0x2E3C3C43), fill = Color(0xFFF0F0F3), press = Color(0x14787880),
            raised = Color(0xFAFFFFFF), edge = Color(0x1A000000), outgoing = Color(0xFF42BEFA) to Color(0xFF05A9F8), incoming = Color(0xFFF1F1F1) to Color(0xFFECECEC), failed = Color(0xFFFF3B30),
        )
        val Dark = dark(fill = Color(0xFF1C1C1E))
        /** On a sheet, which has the color that fields have on a page. */
        internal val DarkSheet = dark(fill = Color(0xFF2C2C2E))
        private fun dark(fill: Color) = Colors(
            dark = true, accent = Color(0xFF0091FF), danger = Color(0xFFFF453A), background = Color.Black, ground = Color.Black, card = Color(0xFF1C1C1E),
            text = Color.White, quiet = Color(0x99EBEBF5), faint = Color(0x4DEBEBF5), line = Color(0x73545458), fill = fill, press = Color(0x33787880),
            raised = Color(0xFA1E1F21), edge = Color(0x1FFFFFFF), outgoing = Color(0xFF3097FF) to Color(0xFF0D85FF), incoming = Color(0xFF2F3135) to Color(0xFF25272B), failed = Color(0xFFFF453A),
        )
    }
}

/** The sizes text comes in. The phone's own font a size smaller than on the iPhone looks as large. */
object Type {
    /** Text goes the way it is written, whatever the phone's language is. */
    private val base = TextStyle(textDirection = TextDirection.Content)
    val large = base.copy(fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.Bold)
    val title = base.copy(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold)
    val name = base.copy(fontSize = 16.sp, lineHeight = 21.sp, fontWeight = FontWeight.Medium)
    val body = base.copy(fontSize = 16.sp, lineHeight = 21.sp)
    val small = base.copy(fontSize = 14.sp, lineHeight = 18.sp)
    val tiny = base.copy(fontSize = 12.sp, lineHeight = 15.sp)
}

/** Corners. A bubble has 18. */
object Shapes {
    val button = RoundedCornerShape(16.dp)
    val card = RoundedCornerShape(20.dp)
    val menu = RoundedCornerShape(24.dp)
    val field = RoundedCornerShape(21.dp)
}

/** [by] of the way from one color to another, as Android's own drawing has them. */
fun blend(from: Int, to: Int, by: Float): Int { var all = 0; for (shift in intArrayOf(24, 16, 8, 0)) all = all or ((((from ushr shift and 0xFF) * (1 - by) + (to ushr shift and 0xFF) * by).toInt()) shl shift); return all }
/** The same color, seen through: 0 is nothing of it, 255 all. */
fun Int.faded(alpha: Int): Int = this and 0xFFFFFF or (alpha shl 24)

private val selection = TextSelectionColors(Colors.Light.accent, Colors.Light.accent.copy(alpha = 0.3f))
private val LocalColors = staticCompositionLocalOf { Colors.Light }

object Inline {
    val colors: Colors @Composable @ReadOnlyComposable get() = LocalColors.current
}

/** What is on a sheet, with colors that show there too. */
@Composable fun OnSheet(content: @Composable () -> Unit) = CompositionLocalProvider(LocalColors provides if (Inline.colors.dark) Colors.DarkSheet else Inline.colors, content = content)

@Composable
fun InlineTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val colors = if (dark) Colors.Dark else Colors.Light
    CompositionLocalProvider(LocalColors provides colors, LocalTextSelectionColors provides selection, content = content)
}
