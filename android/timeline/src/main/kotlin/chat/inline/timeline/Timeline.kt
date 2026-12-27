package chat.inline.timeline

import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filter

/**
 * A chat's messages, newest at the bottom. [onOlder]: the oldest loaded ones come near. [onFailed]: a tap on one that wasn't
 * sent. [take]: one that was just written comes in, from this place in the window.
 */
@Composable
fun Timeline(rows: Flow<List<Row>>, look: Look, padding: PaddingValues, onOlder: () -> Unit, onFailed: (Row) -> Unit, take: () -> Rect?, modifier: Modifier = Modifier) {
    val density = LocalDensity.current; val uris by rememberUpdatedState(LocalUriHandler.current)
    val older by rememberUpdatedState(onOlder); val failed by rememberUpdatedState(onFailed); val from by rememberUpdatedState(take)
    val drawing = remember(look, density) { Drawing(look, density.density, density.fontScale) }
    var width by remember { mutableIntStateOf(0) }; var made by remember { mutableStateOf<MessageList?>(null) }
    LaunchedEffect(made, drawing, rows) {
        val list = made ?: return@LaunchedEffect
        rows.combine(snapshotFlow { width }.filter { it > 0 }, ::Pair).conflate().collect { (rows, width) -> list.show(rows, width, drawing) }
    }
    AndroidView(
        factory = { context ->
            MessageList(
                context, { older() }, { failed(it) }, { from() },
                // Without an app for it, a link does nothing.
                { link -> try { uris.openUri(Uri.parse(link).normalizeScheme().toString()) } catch (_: IllegalArgumentException) {} },
            ).also { made = it }
        },
        update = { list -> with(density) { list.setPadding(0, padding.calculateTopPadding().roundToPx(), 0, padding.calculateBottomPadding().roundToPx()) } },
        onRelease = { made = null },
        // Compose lets a view draw past its edges, and the rows would show behind the field for writing.
        modifier = modifier.fillMaxSize().background(Color(look.background)).onSizeChanged { width = it.width }.clipToBounds(),
    )
}
