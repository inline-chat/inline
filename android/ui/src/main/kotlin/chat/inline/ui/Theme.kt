package chat.inline.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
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
        val Dark = Colors(
            dark = true, accent = Color(0xFF0091FF), danger = Color(0xFFFF453A), background = Color.Black, ground = Color.Black, card = Color(0xFF1C1C1E),
            text = Color.White, quiet = Color(0x99EBEBF5), faint = Color(0x4DEBEBF5), line = Color(0x73545458), fill = Color(0xFF1C1C1E), press = Color(0x33787880),
            raised = Color(0xFA1E1F21), edge = Color(0x1FFFFFFF), outgoing = Color(0xFF3097FF) to Color(0xFF0D85FF), incoming = Color(0xFF2F3135) to Color(0xFF25272B), failed = Color(0xFFFF453A),
        )
    }
}

/** The sizes text comes in. The phone's own font a size smaller than on the iPhone looks as large. */
object Type {
    val large = TextStyle(fontSize = 28.sp, lineHeight = 34.sp, fontWeight = FontWeight.Bold)
    val title = TextStyle(fontSize = 20.sp, lineHeight = 26.sp, fontWeight = FontWeight.SemiBold)
    val name = TextStyle(fontSize = 16.sp, lineHeight = 21.sp, fontWeight = FontWeight.Medium)
    val body = TextStyle(fontSize = 16.sp, lineHeight = 21.sp)
    val small = TextStyle(fontSize = 14.sp, lineHeight = 18.sp)
    val tiny = TextStyle(fontSize = 12.sp, lineHeight = 15.sp)
}

/** Corners. A bubble has 18. */
object Shapes {
    val button = RoundedCornerShape(16.dp)
    val card = RoundedCornerShape(20.dp)
    val menu = RoundedCornerShape(24.dp)
    val field = RoundedCornerShape(21.dp)
}

private val LocalColors = staticCompositionLocalOf { Colors.Light }

object Inline {
    val colors: Colors @Composable @ReadOnlyComposable get() = LocalColors.current
}

@Composable
fun InlineTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    val colors = if (dark) Colors.Dark else Colors.Light
    val base = if (dark) darkColorScheme() else lightColorScheme()
    // Google's own parts, where we use them.
    val scheme = base.copy(
        primary = colors.accent, onPrimary = Color.White, secondary = colors.accent, background = colors.background, onBackground = colors.text, surface = colors.background, onSurface = colors.text,
        surfaceVariant = colors.fill, onSurfaceVariant = colors.quiet, surfaceContainerLowest = colors.background, surfaceContainerLow = if (dark) colors.card else colors.ground, surfaceContainer = colors.card,
        surfaceContainerHigh = colors.card, surfaceContainerHighest = colors.fill, outline = colors.quiet, outlineVariant = colors.line, error = colors.danger, onError = Color.White,
    )
    CompositionLocalProvider(LocalColors provides colors) { MaterialTheme(scheme, content = content) }
}
