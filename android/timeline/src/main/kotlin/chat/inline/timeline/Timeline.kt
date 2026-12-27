package chat.inline.timeline

import android.content.Context
import android.graphics.Canvas
import android.net.Uri
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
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
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.ViewCompat
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.withContext

/** Which list shows the messages. All three stay until one is picked on a real phone, then the other two go. */
enum class ListKind {
    /** Our own drawing in a RecyclerView. The least work in every round of the lab. */
    Drawn,

    /** Our own drawing in Compose's list. */
    DrawnInCompose,

    /** Compose all the way, with the settings Google gives for long lists. The least code. */
    Compose,
}

/** A chat's messages, newest at the bottom. [onOlder]: the oldest loaded ones come near. [onFailed]: a tap on one that wasn't sent. */
@Composable
fun Timeline(rows: List<Row>, kind: ListKind, look: Look, padding: PaddingValues, onOlder: () -> Unit, onFailed: (Row) -> Unit, modifier: Modifier = Modifier) {
    val sized = modifier.fillMaxSize().background(Color(look.background)); val uris = LocalUriHandler.current
    // Without an app for it, a link does nothing.
    val open = remember(uris) { object : UriHandler { override fun openUri(uri: String) { try { uris.openUri(Uri.parse(uri).normalizeScheme().toString()) } catch (_: IllegalArgumentException) {} } } }
    if (kind == ListKind.Compose) return CompositionLocalProvider(LocalUriHandler provides open) { ComposeList(rows, look, padding, onOlder, onFailed, sized) }

    val density = LocalDensity.current
    val drawing = remember(look, density) { Drawing(look, density.density, density.fontScale) }
    var width by remember { mutableIntStateOf(0) }
    val input by rememberUpdatedState(rows)
    val shown = remember { Shown() }
    LaunchedEffect(drawing) {
        snapshotFlow { input to width }.filter { it.second > 0 }.conflate().collect { (rows, width) -> shown.show(rows, width, drawing) }
    }
    val list = sized.onSizeChanged { width = it.width }
    if (kind == ListKind.Drawn) DrawnList(shown, drawing, padding, onOlder, onFailed, open::openUri, list) else DrawnInCompose(shown, drawing, padding, onOlder, onFailed, open::openUri, list)
}

/** The measured rows on screen. They are measured, and compared with the ones before, away from the main thread. */
internal class Shown {
    var rows by mutableStateOf(emptyList<Measured>())
        private set
    var adapter: Rows? = null
    var list: LazyListState? = null
    private var by: Drawing? = null

    suspend fun show(new: List<Row>, width: Int, drawing: Drawing) {
        val old = rows; val lend = by === drawing
        val (measured, difference) = withContext(Dispatchers.Default) {
            val before = if (lend) old.associateBy { it.row.key } else emptyMap()
            val measured = new.map { drawing.measure(it, width, before[it.key]) }
            measured to if (adapter == null) null else difference(old, measured)
        }
        by = drawing; list?.follow(old.map { it.row }, new); rows = measured
        adapter?.show(measured, difference)
    }

    private fun difference(old: List<Measured>, new: List<Measured>) = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
        override fun getOldListSize() = old.size
        override fun getNewListSize() = new.size
        override fun areItemsTheSame(a: Int, b: Int) = old[a].row.key == new[b].row.key
        override fun areContentsTheSame(a: Int, b: Int) = old[a] === new[b]
    }, false)
}

/**
 * Something was written here, or is tried again, and now stands before what was the newest message. That isn't so when the
 * newest one was deleted, or when one that wasn't sent is first again because the one above it went out.
 */
internal fun wentOut(old: List<Row>, new: List<Row>): Boolean {
    val first = new.firstOrNull() ?: return false; val last = old.firstOrNull() ?: return false
    return first.here && old.none { it.key == first.key && (!it.failed || first.failed) } && new.indexOfFirst { it.key == last.key } > 0
}

/** Before the rows change: someone at the newest message stays there, and sending goes there. Otherwise Compose keeps everyone's place. */
internal fun LazyListState.follow(old: List<Row>, new: List<Row>) {
    if (old.isNotEmpty() && old.first().key != new.firstOrNull()?.key && (firstVisibleItemIndex == 0 && firstVisibleItemScrollOffset == 0 || wentOut(old, new))) requestScrollToItem(0)
}

// ---- drawn rows in a RecyclerView ----

private class RowView(context: Context, private val onLink: (String) -> Unit) : View(context) {
    var drawing: Drawing? = null
    private var pressed: String? = null
    private var actions = emptyList<Int>()
    var measured: Measured? = null
        set(value) {
            if (field === value) return
            val resize = field?.height != value?.height
            field = value; contentDescription = value?.row?.spoken
            // A screen reader can't point at a link in a drawing. It offers them as actions of the row.
            actions.forEach { ViewCompat.removeAccessibilityAction(this, it) }
            actions = value?.row?.links.orEmpty().map { (words, link) -> ViewCompat.addAccessibilityAction(this, words) { _, _ -> onLink(link); true } }
            if (resize) requestLayout()
            invalidate()
        }
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) = setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), measured?.height ?: 0)
    override fun onDraw(canvas: Canvas) { measured?.let { drawing?.draw(canvas, it) } }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> pressed = measured?.let { drawing?.link(it, event.x, event.y) }
            MotionEvent.ACTION_CANCEL -> pressed = null
            MotionEvent.ACTION_UP -> if (pressed != null) return performClick()
        }
        return pressed != null || super.onTouchEvent(event)
    }
    override fun performClick(): Boolean { val link = pressed ?: return super.performClick(); pressed = null; onLink(link); return true }
}

internal class Rows(private var rows: List<Measured>, var drawing: Drawing, private val list: RecyclerView, private val onFailed: (Row) -> Unit, private val onLink: (String) -> Unit) : RecyclerView.Adapter<Rows.Holder>() {
    class Holder(view: View) : RecyclerView.ViewHolder(view)

    // After the phone was turned, the list goes back to where it was once there are rows.
    init { stateRestorationPolicy = StateRestorationPolicy.PREVENT_WHEN_EMPTY }

    fun show(new: List<Measured>, difference: DiffUtil.DiffResult?) {
        // Someone at the newest message stays there. Everyone else keeps their place.
        val stay = rows.isNotEmpty() && !list.canScrollVertically(1) || wentOut(rows.map { it.row }, new.map { it.row })
        rows = new
        if (difference == null) notifyItemRangeChanged(0, new.size) else difference.dispatchUpdatesTo(this)
        if (stay) list.scrollToPosition(0)
    }
    override fun getItemCount() = rows.size
    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) = Holder(RowView(parent.context, onLink).apply { layoutParams = RecyclerView.LayoutParams(-1, -2) })
    override fun onBindViewHolder(holder: Holder, position: Int) { (holder.itemView as RowView).let { view ->
        val measured = rows[position]
        view.drawing = drawing; view.measured = measured
        if (measured.row.failed) view.setOnClickListener { onFailed(measured.row) } else { view.setOnClickListener(null); view.isClickable = false }
    } }
}

@Composable
private fun DrawnList(shown: Shown, drawing: Drawing, padding: PaddingValues, onOlder: () -> Unit, onFailed: (Row) -> Unit, onLink: (String) -> Unit, modifier: Modifier) {
    val density = LocalDensity.current; val older by rememberUpdatedState(onOlder); val failed by rememberUpdatedState(onFailed); val link by rememberUpdatedState(onLink)
    AndroidView(
        factory = { context ->
            RecyclerView(context).apply {
                id = R.id.timeline
                layoutManager = LinearLayoutManager(context, RecyclerView.VERTICAL, true)
                setHasFixedSize(true); clipToPadding = false; itemAnimator = null
                adapter = Rows(shown.rows, drawing, this, { failed(it) }, { link(it) }).also { shown.adapter = it }
                addOnScrollListener(object : RecyclerView.OnScrollListener() {
                    private var asked = 0
                    override fun onScrolled(recyclerView: RecyclerView, dx: Int, dy: Int) {
                        val manager = recyclerView.layoutManager as LinearLayoutManager
                        // Once for as many rows as there are, and not in every frame. Again when someone comes back to the end.
                        if (manager.findLastVisibleItemPosition() < manager.itemCount - NEAR) asked = 0
                        else if (manager.itemCount != asked) { asked = manager.itemCount; older() }
                    }
                })
            }
        },
        update = { list ->
            shown.adapter?.drawing = drawing
            with(density) { list.setPadding(0, padding.calculateTopPadding().roundToPx(), 0, padding.calculateBottomPadding().roundToPx()) }
        },
        onRelease = { shown.adapter = null },
        // Compose lets a view draw past its edges, and the rows would show behind the field for writing.
        modifier = modifier.clipToBounds(),
    )
}

// ---- drawn rows in Compose's list ----

@Composable
private fun DrawnInCompose(shown: Shown, drawing: Drawing, padding: PaddingValues, onOlder: () -> Unit, onFailed: (Row) -> Unit, onLink: (String) -> Unit, modifier: Modifier) {
    val state = rememberLazyListState(); val link by rememberUpdatedState(onLink)
    Older(state, onOlder)
    DisposableEffect(shown) { shown.list = state; onDispose { shown.list = null } }
    LazyColumn(modifier, state, contentPadding = padding, reverseLayout = true) {
        items(shown.rows, key = { it.row.key }, contentType = { 0 }) { measured ->
            val links = measured.row.links
            // Not a height we ask for: Compose can't ask for more than 262,142 pixels, which is some 5,000 lines.
            Layout(
                Modifier.semantics { contentDescription = measured.row.spoken; if (links.isNotEmpty()) customActions = links.map { (words, to) -> CustomAccessibilityAction(words) { link(to); true } } }
                    .failed(measured.row, onFailed)
                    // It takes every tap, also those for the row.
                    .then(if (links.isEmpty()) Modifier else Modifier.pointerInput(measured) { detectTapGestures { at -> val to = drawing.link(measured, at.x, at.y); if (to != null) link(to) else if (measured.row.failed) onFailed(measured.row) } })
                    .drawBehind { drawIntoCanvas { drawing.draw(it.nativeCanvas, measured) } },
            ) { _, space -> layout(space.maxWidth, measured.height) {} }
        }
    }
}

@Composable
internal fun Older(state: LazyListState, onOlder: () -> Unit) {
    val older by rememberUpdatedState(onOlder)
    LaunchedEffect(state) {
        snapshotFlow { state.layoutInfo.let { it.totalItemsCount to ((it.visibleItemsInfo.lastOrNull()?.index ?: -1) >= it.totalItemsCount - NEAR) } }.distinctUntilChanged().filter { it.second }.collect { older() }
    }
}

internal fun Modifier.failed(row: Row, onFailed: (Row) -> Unit) = if (row.failed) clickable { onFailed(row) } else this

private const val NEAR = 15
