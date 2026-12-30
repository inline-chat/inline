package chat.inline.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** How high the bar at the top is, without the phone's own. */
val BarHeight = 60.dp

/**
 * A screen: its content goes on behind the bar at the top, which has no edge but fades out. [bottom] floats over the lower
 * end. The content gets the room that both take, to keep it free at its ends.
 */
@Composable
fun Screen(bar: @Composable RowScope.() -> Unit, modifier: Modifier = Modifier, background: Color = Inline.colors.background, bottomRoom: Dp = 0.dp, bottom: @Composable BoxScope.() -> Unit = { Foot(background) }, content: @Composable (PaddingValues) -> Unit) {
    val top = topEdge(); val below = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    Box(modifier.fillMaxSize().background(background)) {
        // Held sideways, a phone has its camera and its buttons at the sides.
        Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) { content(PaddingValues(top = top + BarHeight, bottom = below + bottomRoom)) }
        Fade(top + BarHeight + 12.dp, background)
        TopBar(content = bar)
        bottom()
    }
}

/** What the phone keeps for itself at the top. The clock can be hidden while the camera is still there. Not `safeDrawing`, which changes with every step of the keyboard. */
@Composable
fun topEdge(): Dp = WindowInsets.statusBars.union(WindowInsets.displayCutout).asPaddingValues().calculateTopPadding()

/** Keeps the phone's own buttons readable over what scrolls behind them. */
@Composable
private fun BoxScope.Foot(color: Color) = Fade(WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding() + 14.dp, color, up = true)

/** From the background at the edge to nothing. */
@Composable
fun BoxScope.Fade(height: Dp, color: Color = Inline.colors.background, up: Boolean = false) {
    // Solid behind what the bar says, so that nothing can be read through it, and gone right after.
    val stops = arrayOf(0f to color, 0.6f to color.copy(alpha = 0.96f), 0.78f to color.copy(alpha = 0.78f), 0.9f to color.copy(alpha = 0.32f), 1f to color.copy(alpha = 0f))
    Box(Modifier.align(if (up) Alignment.BottomCenter else Alignment.TopCenter).fillMaxWidth().height(height).background(if (up) Brush.verticalGradient(*stops.map { 1f - it.first to it.second }.reversed().toTypedArray()) else Brush.verticalGradient(*stops)))
}

@Composable
fun TopBar(modifier: Modifier = Modifier, content: @Composable RowScope.() -> Unit) =
    Row(modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal)).fillMaxWidth().height(BarHeight).padding(horizontal = 16.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically, content)

/** The usual bar: back, a title in the middle, and what there is to do here. */
@Composable
fun RowScope.TitleBar(title: String, back: String, onBack: (() -> Unit)?, icon: Icons = Icons.Back, actions: @Composable RowScope.() -> Unit = {}) {
    Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) { if (onBack != null) RoundButton(icon, back, onTap = onBack) }
    Text(title, Modifier.widthIn(max = 220.dp).semantics { heading() }, Type.name.copy(fontSize = 17.sp, fontWeight = FontWeight.SemiBold), lines = 1)
    Row(Modifier.weight(1f), Arrangement.spacedBy(8.dp, Alignment.End), Alignment.CenterVertically, actions)
}

class Tab(val icon: Icons, val title: String, val count: Int = 0)

val TabBarHeight = 60.dp

/** The parts of the app, floating at the bottom, and beside them the one thing that is done most. */
@Composable
fun BoxScope.TabBar(tabs: List<Tab>, chosen: Int, action: Icons, actionTitle: String, onAction: () -> Unit, onChoose: (Int) -> Unit) {
    val colors = Inline.colors; val below = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    Fade(below + TabBarHeight + 24.dp, up = true)
    Row(Modifier.align(Alignment.BottomCenter).widthIn(max = 480.dp).fillMaxWidth().padding(horizontal = 18.dp).padding(bottom = below + 10.dp).height(TabBarHeight), Arrangement.spacedBy(8.dp)) {
        Row(Modifier.weight(1f).fillMaxHeight().floating().padding(4.dp)) {
            tabs.forEachIndexed { i, tab ->
                val on = i == chosen; val color by animateColorAsState(if (on) colors.accent else colors.text, label = "tab"); val behind by animateColorAsState(if (on) colors.text.copy(alpha = 0.07f) else Color.Transparent, label = "behind")
                Column(Modifier.weight(1f).fillMaxHeight().background(behind, CircleShape).tap(CircleShape, role = Role.Tab) { onChoose(i) }.semantics { selected = on }, Arrangement.Center, Alignment.CenterHorizontally) {
                    Box { Icon(tab.icon, null, size = 25.dp, color = color); if (tab.count > 0) Badge(tab.count, Modifier.align(Alignment.TopEnd).offset(12.dp, (-4).dp)) }
                    Text(tab.title, style = Type.tiny.copy(fontSize = 11.sp, fontWeight = FontWeight.SemiBold), color = color, lines = 1)
                }
            }
        }
        RoundButton(action, actionTitle, size = TabBarHeight, iconSize = 26.dp, onTap = onAction)
    }
}
