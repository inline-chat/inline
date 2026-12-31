package chat.inline.timeline

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.layout.layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.viewinterop.AndroidView
import chat.inline.ui.Inline
import chat.inline.ui.LocalPictures
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flowOf

/** For the screen around the list: where it stands, and what it can be told. */
@Stable class TimelineState {
    /** Someone has scrolled away from the newest message. */
    var far by mutableStateOf(false)
        internal set
    internal var list by mutableStateOf<MessageList?>(null)

    fun toNewest() { list?.toNewest() }
    /** False if the message isn't loaded. */
    fun go(id: Long): Boolean = list?.go(id) ?: false
    /** The messages in sight right now, by number. */
    fun inSight(): Set<Long> = list?.inSight().orEmpty()
    /** The rows that are picked, by key. While this isn't null, a tap picks one and does nothing else. */
    var picked by mutableStateOf<Set<Long>?>(null)
    /** What was lifted out goes back to its place. */
    fun release() { list?.held = null }
}

/** A chat's messages, newest at the bottom. It fills the screen, and [padding] is what lies over its ends. That is asked for whenever the list is laid out, so that a keyboard can move with it frame by frame and nothing is put together anew. */
@Composable
fun Timeline(rows: Flow<List<Row>>, padding: PaddingValues, state: TimelineState, actions: TimelineActions, modifier: Modifier = Modifier, live: Flow<Live> = NOTHING) {
    val density = LocalDensity.current; val colors = Inline.colors; val pictures by rememberUpdatedState(LocalPictures.current); val work = rememberCoroutineScope()
    val rtl = LocalLayoutDirection.current == LayoutDirection.Rtl
    val drawing = remember(colors, density, rtl) { Drawing(colors, density, rtl) }
    var width by remember { mutableIntStateOf(0) }
    LaunchedEffect(state.list, drawing, rows) {
        val list = state.list ?: return@LaunchedEffect
        rows.combine(snapshotFlow { width }.filter { it > 0 }, ::Pair).conflate().collect { (rows, width) -> list.show(rows, width, drawing) }
    }
    LaunchedEffect(state.list) { val list = state.list ?: return@LaunchedEffect; snapshotFlow { state.picked }.collect { list.picked = it } }
    LaunchedEffect(state.list, live) { val list = state.list ?: return@LaunchedEffect; live.collect { list.live = it } }
    AndroidView(
        factory = { context -> MessageList(context, actions, { pictures }, work) { state.far = it }.also { state.list = it } },
        onRelease = { state.list = null },
        // Compose lets a view draw past its edges.
        modifier = modifier.fillMaxSize().background(colors.background).onSizeChanged { width = it.width }.clipToBounds().layout { list, room ->
            state.list?.room(padding.calculateTopPadding().roundToPx(), padding.calculateBottomPadding().roundToPx())
            list.measure(room).let { layout(it.width, it.height) { it.place(0, 0) } }
        },
    )
}

private val NOTHING = flowOf(Live())
