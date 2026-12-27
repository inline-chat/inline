package chat.inline.timeline

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.os.Bundle
import android.os.Parcelable
import android.view.AbsSavedState
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import androidx.compose.ui.geometry.Rect
import androidx.core.view.ViewCompat
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.max
import kotlin.math.min

/** The rows of a chat, each drawn by us. It is laid out from the bottom: the newest one is the first, and what comes before is added at the far end. */
internal class MessageList(context: Context, private val onOlder: () -> Unit, private val onFailed: (Row) -> Unit, private val take: () -> Rect?, private val onLink: (String) -> Unit) : RecyclerView(context) {
    private val motion = Motion(this, ::run)
    /** The answers that are being written, by the key of their row. */
    private val paces = HashMap<Long, Pace>()
    private val manager = object : LinearLayoutManager(context, VERTICAL, true) {
        override fun onLayoutCompleted(state: State) { super.onLayoutCompleted(state); down = false; motion.begin() }
    }
    private val rows = Rows()
    private var by: Drawing? = null
    /** On its way to the newest message with the next layout. */
    private var down = false
    /** Where this list stood before the phone was turned or the app was closed: the key of a row, and how far its bottom was above ours. */
    private var stood: Pair<Long, Int>? = null
    private val sliver = (44 * resources.displayMetrics.density).toInt()

    init {
        id = R.id.timeline
        layoutManager = manager; adapter = rows; itemAnimator = motion
        setHasFixedSize(true); clipToPadding = false
        // A bubble that gets smaller is still larger than its row for a moment.
        clipChildren = false
        addOnScrollListener(object : OnScrollListener() {
            private var asked = 0
            override fun onScrolled(list: RecyclerView, dx: Int, dy: Int) {
                // Once for as many rows as there are, and not in every frame. Again when someone comes back to the end.
                if (manager.findLastVisibleItemPosition() < manager.itemCount - NEAR) asked = 0
                else if (manager.itemCount != asked) { asked = manager.itemCount; onOlder() }
            }
        })
    }

    /** The rows are measured, and compared with the ones before, away from the main thread. One call after the other. */
    suspend fun show(new: List<Row>, width: Int, drawing: Drawing) {
        val old = rows.all; val same = by === drawing && old.firstOrNull()?.width == width; val more = HashMap<Long, Pair<Int, Int>>()
        val (measured, difference) = withContext(Dispatchers.Default) {
            val before = old.associateBy { it.row.key }
            val measured = new.map { row ->
                val was = before[row.key]
                if (was != null && was.row.pieces != row.pieces) { val from = was.row.text; val to = row.text; if (to.length > from.length && to.startsWith(from)) more[row.key] = from.length to to.length else more[row.key] = 0 to 0 }
                drawing.measure(row, width, was.takeIf { by === drawing })
            }
            measured to difference(old, measured)
        }
        by = drawing
        // "Remove animations" in the phone's settings counts here too.
        val still = !same || !ValueAnimator.areAnimatorsEnabled(); val out = wentOut(old.map { it.row }, new)
        val cut = if (still) paces.filterValues { it.shown?.end != null }.keys.toSet() else emptySet()
        if (still) paces.clear()
        else for ((key, letters) in more) if (letters.second == 0) paces.remove(key) else paces.getOrPut(key) { Pace(letters.first.toFloat(), letters.first) }.grow(letters.second)
        if (paces.isNotEmpty()) { val at = measured.associateBy { it.row.key }; paces.entries.removeAll { (key, pace) -> at[key]?.let { pace.shown = drawing.upTo(it, pace.letters.toInt()); false } ?: true }; motion.tick() }
        motion.still = still
        motion.sent = if (out && old.none { it.row.key == new[0].key }) take()?.let { new[0].key to it } else null
        change(old, measured, out) {
            rows.all = measured; difference.dispatchUpdatesTo(rows)
            if (cut.isNotEmpty()) measured.forEachIndexed { at, it -> if (it.row.key in cut) rows.notifyItemChanged(at) }
        }
    }

    /** Someone at the newest message stays there, and sending goes there. */
    private inline fun change(old: List<Measured>, new: List<Measured>, out: Boolean, make: () -> Unit) {
        if (out) { down = true; stopScroll() }
        val hold = if (old.isEmpty()) back(new) else if (down || !canScrollVertically(1)) 0 to 0 else place(new)
        make()
        if (hold != null) manager.scrollToPositionWithOffset(hold.first, hold.second)
    }

    /** The answers go on by some letters. Their rows are laid out again only when a line is full. */
    private fun run(seconds: Float): Boolean {
        val drawing = by ?: return false; val all = rows.all; val full = ArrayList<Int>()
        for ((key, pace) in paces) {
            pace.step(seconds)
            val end = pace.shown?.end
            if (end == null || pace.letters.toInt() <= end.to && !pace.finished) continue
            val at = all.indexOfFirst { it.row.key == key }; pace.shown = drawing.upTo(all[at], pace.letters.toInt()); full += at
        }
        for (i in 0 until childCount) (getChildAt(i) as RowView).let { view -> paces[view.measured?.row?.key]?.let { view.letters = it.letters } }
        if (full.isNotEmpty()) change(all, all, false) { full.forEach(rows::notifyItemChanged) }
        paces.values.removeAll { it.idle }
        return paces.isNotEmpty()
    }

    override fun onDetachedFromWindow() { super.onDetachedFromWindow(); motion.stop() }
    override fun onAttachedToWindow() { super.onAttachedToWindow(); if (paces.isNotEmpty()) motion.tick() }

    /**
     * Everyone else keeps their place: the lowest row that shows more than a sliver keeps its top edge where it is. It may be
     * an answer that grows below what is being read. The Mac app has the same rule. The row's new position, and how far its bottom is above ours.
     */
    private fun place(new: List<Measured>): Pair<Int, Int>? {
        for (view in seen()) {
            val key = view.measured?.row?.key; val at = new.indexOfFirst { it.row.key == key }
            if (at >= 0) return at to height - paddingBottom - view.top - shown(new[at]).height
        }
        return null
    }

    /** From the lowest one up, those that show more than a sliver. What a view shows counts, and not its number: that can be of another list than ours, since a second change may come before the first is laid out. */
    private fun seen(): List<RowView> {
        val seen = (0 until manager.childCount).map { manager.getChildAt(it) as RowView }.sortedByDescending { it.bottom }
        return seen.filter { min(it.bottom, height - paddingBottom) - max(it.top, paddingTop) >= min(it.height, sliver) }.ifEmpty { seen }
    }

    /** The first rows are here. They can be of another width than before, so what showed of a row may not be there any more. */
    private fun back(new: List<Measured>): Pair<Int, Int> {
        val (key, above) = stood ?: return 0 to 0
        if (new.isNotEmpty()) stood = null
        val at = new.indexOfFirst { it.row.key == key }
        return if (at < 0) 0 to 0 else at to max(above, min(sliver, new[at].height) - new[at].height)
    }

    override fun onSaveInstanceState(): Parcelable {
        super.onSaveInstanceState()
        val now = if (!canScrollVertically(1)) stood else if (down) null else seen().firstOrNull()?.let { view -> view.measured?.let { it.row.key to height - paddingBottom - view.bottom } }
        return Bundle().apply { now?.let { putLong("key", it.first); putInt("above", it.second) } }
    }
    override fun onRestoreInstanceState(state: Parcelable) {
        super.onRestoreInstanceState(AbsSavedState.EMPTY_STATE)
        stood = (state as? Bundle)?.takeIf { it.containsKey("key") }?.let { it.getLong("key") to it.getInt("above") }
    }

    private fun shown(measured: Measured) = paces[measured.row.key]?.shown ?: measured

    private fun difference(old: List<Measured>, new: List<Measured>) = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
        override fun getOldListSize() = old.size
        override fun getNewListSize() = new.size
        override fun areItemsTheSame(a: Int, b: Int) = old[a].row.key == new[b].row.key
        override fun areContentsTheSame(a: Int, b: Int) = old[a] === new[b]
    }, false)

    private inner class Rows : Adapter<Holder>() {
        var all = emptyList<Measured>()
        override fun getItemCount() = all.size
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) = Holder(RowView(parent.context, onLink).apply { layoutParams = LayoutParams(-1, -2) })
        override fun onBindViewHolder(holder: Holder, position: Int) = holder.view.let { view ->
            val measured = all[position]
            view.drawing = by; view.measured = shown(measured); paces[measured.row.key]?.let { view.letters = it.letters }
            if (measured.row.failed) view.setOnClickListener { onFailed(measured.row) } else { view.setOnClickListener(null); view.isClickable = false }
        }
    }

    private companion object { const val NEAR = 15 }
}

internal class Holder(val view: RowView) : RecyclerView.ViewHolder(view)

/**
 * Something was written here, or is tried again, and now stands before what was the newest message. That isn't so when the
 * newest one was deleted, or when one that wasn't sent is first again because the one above it went out.
 */
internal fun wentOut(old: List<Row>, new: List<Row>): Boolean {
    val first = new.firstOrNull() ?: return false; val last = old.firstOrNull() ?: return false
    return first.here && old.none { it.key == first.key && (!it.failed || first.failed) } && new.indexOfFirst { it.key == last.key } > 0
}

internal class RowView(context: Context, private val onLink: (String) -> Unit) : View(context) {
    var drawing: Drawing? = null
    /** While it is on its way to its own size. */
    var bubble: Bubble? = null
        set(value) { field = value; invalidate() }
    /** Drawn above the whole window for now. */
    var away = false
        set(value) { if (field != value) { field = value; invalidate() } }
    /** Of an answer that isn't shown to its end yet. */
    var letters = 0f
        set(value) { if (field != value) { field = value; if (measured?.end != null) invalidate() } }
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
    override fun onDraw(canvas: Canvas) { if (!away) paint(canvas) }
    fun paint(canvas: Canvas) { measured?.let { drawing?.draw(canvas, it, bubble ?: it.bubble, letters) } }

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
