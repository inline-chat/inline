package chat.inline.timeline

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.os.Bundle
import android.os.Parcelable
import android.os.SystemClock
import android.view.AbsSavedState
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.toArgb
import androidx.core.view.ViewCompat
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import chat.inline.ui.Pictures
import chat.inline.ui.faded
import chat.inline.ui.rest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/** What the list tells and asks the screen it is on. */
interface TimelineActions {
    /** The oldest loaded messages come near. */
    fun older() {}
    /** The newest message that was in sight. */
    fun seen(id: Long) {}
    /** One that was just written comes in: from where in the window? */
    fun take(): Sent? = null
    fun retry(row: Row) {}
    /** A finger stays on a message. It is hidden here until [TimelineState.release]. */
    fun hold(held: Held) {}
    fun reply(row: Row) {}
    /** Tapped twice, where there is nothing that a tap is for. Whether that did something. */
    fun twice(row: Row): Boolean = false
    fun touch(row: Row, spot: Spot) {}
    /** While several are being picked: this one too, or not any more. */
    fun pick(row: Row) {}
    /** A finger goes over the voice message that is played: to there, from 0 to 1. */
    fun seek(file: Attached, to: Float) {}
}

/** The field for writing, and the room for text in it. In pixels of the window. */
class Sent(val field: androidx.compose.ui.geometry.Rect, val text: androidx.compose.ui.geometry.Rect)

/** A message that was lifted out of the list, to be drawn above it. */
class Held internal constructor(val row: Row, /** Its bubble in the window. */ val place: androidx.compose.ui.geometry.Rect, private val paint: (Canvas) -> Unit) {
    /** From the upper left corner of [place]. */
    fun draw(canvas: Canvas) = paint(canvas)
}

/** The rows of a chat, each drawn by us. It is laid out from the bottom: the newest one is the first, and what comes before is added at the far end. */
internal class MessageList(context: Context, private val actions: TimelineActions, private val pictures: () -> Pictures?, private val work: CoroutineScope, private val onFar: (Boolean) -> Unit) : RecyclerView(context) {
    private val motion = Motion(this, ::run)
    /** The answers that are being written, by the key of their row. */
    private val paces = HashMap<Long, Pace>()
    private val manager = object : LinearLayoutManager(context, VERTICAL, true) {
        override fun onLayoutCompleted(state: State) { super.onLayoutCompleted(state); down = false; motion.begin(); look() }
    }
    private val rows = Rows()
    private val under = Under()
    private var by: Drawing? = null
    var skin: Skin? = null
        private set
    /** On its way to the newest message with the next layout. */
    private var down = false
    /** Nobody has moved it yet, and all there was to show is the one message that the chat list has. */
    private var fresh = true
    /** Where this list stood before the phone was turned or the app was closed: the key of a row, and how far its bottom was above ours. */
    private var stood: Pair<Long, Int>? = null
    /** The row that is lifted out, and the one that someone was brought to. */
    var held: Long? = null
        set(value) { field = value; for (i in 0 until childCount) (getChildAt(i) as RowView).let { it.hidden = it.measured?.row?.key == value && value != null }; invalidate() }
    private var lit: Long? = null; private var light = 0f
    /** The rows that are picked. Null: a tap does what it does. */
    var picked: Set<Long>? = null
        set(value) { if (field == value) return; field = value; for (i in 0 until childCount) mark(getChildAt(i) as RowView); invalidate() }
    private fun mark(view: RowView) { view.whole = picked != null; view.isSelected = view.measured?.row?.key?.let { it in picked.orEmpty() } == true }
    private fun canBePicked(row: Row) = row.id > 0 && row.kind == Row.Kind.Message
    private var far = false
    private val density = resources.displayMetrics.density
    private fun dp(value: Float) = value * density
    private val sliver = dp(44f).toInt()

    init {
        id = R.id.timeline
        layoutManager = manager; adapter = rows; itemAnimator = motion
        setHasFixedSize(true); clipToPadding = false
        // A bubble that gets smaller is still larger than its row for a moment.
        clipChildren = false
        addItemDecoration(under)
        addOnItemTouchListener(Pull())
        addOnScrollListener(object : OnScrollListener() {
            private var asked = 0
            override fun onScrolled(list: RecyclerView, dx: Int, dy: Int) {
                look()
                if (dy != 0) { fresh = false; if (scrollState != SCROLL_STATE_IDLE) sayDay() }
                // Once for as many rows as there are, and not in every frame. Again when someone comes back to the end.
                if (manager.findLastVisibleItemPosition() < manager.itemCount - NEAR) asked = 0
                else if (manager.itemCount != asked) { asked = manager.itemCount; actions.older() }
            }
            override fun onScrollStateChanged(list: RecyclerView, state: Int) { if (state == SCROLL_STATE_IDLE) day.hide() }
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
        if (by !== drawing) { by = drawing; skin = Skin(drawing).also { it.over(height) } }
        // "Remove animations" in the phone's settings counts here too.
        val still = !same || !ValueAnimator.areAnimatorsEnabled(); val out = wentOut(old.map { it.row }, new)
        val cut = if (still) paces.filterValues { it.shown?.end != null }.keys.toSet() else emptySet()
        if (still) paces.clear()
        else for ((key, letters) in more) if (letters.second == 0) paces.remove(key) else paces.getOrPut(key) { Pace(letters.first.toFloat(), letters.first) }.grow(letters.second)
        if (paces.isNotEmpty()) { val at = measured.associateBy { it.row.key }; paces.entries.removeAll { (key, pace) -> at[key]?.let { pace.shown = drawing.upTo(it, pace.letters.toInt()); false } ?: true }; motion.tick() }
        motion.still = still
        motion.sent = if (out && old.none { it.row.key == new[0].key }) actions.take()?.let { new[0].key to it } else null
        change(old, measured, out) {
            rows.all = measured; difference.dispatchUpdatesTo(rows)
            if (cut.isNotEmpty()) measured.forEachIndexed { at, it -> if (it.row.key in cut) rows.notifyItemChanged(at) }
        }
        invalidate()
    }

    /** Someone at the newest message stays there, and sending goes there. */
    private inline fun change(old: List<Measured>, new: List<Measured>, out: Boolean, make: () -> Unit) {
        if (out) { down = true; stopScroll() }
        val hold = if (old.isEmpty() || fresh && !out && old.count { it.row.kind == Row.Kind.Message } < 2) back(new) else if (down || !canScrollVertically(1)) 0 to 0 else place(new)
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
    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) { super.onSizeChanged(w, h, oldw, oldh); skin?.over(h) }

    // ---- where it stands ----

    /** What lies over the list at its ends: the bar, and the field with the keyboard under it. What is lowest stays as far above the field as it is. */
    fun room(top: Int, bottom: Int) {
        if (paddingTop == top && paddingBottom == bottom) return
        val low = if (childCount == 0 || down || isLayoutRequested || hasPendingAdapterUpdates()) null else if (!canScrollVertically(1)) 0 to 0 else seen().first().let { manager.getPosition(it) to height - paddingBottom - it.bottom }
        setPadding(0, top, 0, bottom)
        if (low != null) manager.scrollToPositionWithOffset(low.first, low.second)
    }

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

    /** The first rows are here: back to where it stood, or else to the first message that wasn't read. They can be of another width than before, so what showed of a row may not be there any more. */
    private fun back(new: List<Measured>): Pair<Int, Int> {
        val (key, above) = stood ?: run {
            val unread = new.indexOfFirst { it.row.kind == Row.Kind.Unread }
            return if (unread <= 0) 0 to 0 else unread to height - paddingTop - paddingBottom - new[unread].height
        }
        if (new.isNotEmpty()) stood = null
        val at = new.indexOfFirst { it.row.key == key }
        return if (at < 0) 0 to 0 else at to max(above, min(sliver, new[at].height) - new[at].height)
    }

    override fun onSaveInstanceState(): Parcelable {
        super.onSaveInstanceState()
        // Nobody who stood at the newest message is taken back to the first one that was new.
        val now = if (childCount == 0) stood else if (down || !canScrollVertically(1)) NEWEST else seen().firstOrNull()?.let { view -> view.measured?.let { it.row.key to height - paddingBottom - view.bottom } }
        return Bundle().apply { now?.let { putLong("key", it.first); putInt("above", it.second) } }
    }
    override fun onRestoreInstanceState(state: Parcelable) {
        super.onRestoreInstanceState(AbsSavedState.EMPTY_STATE)
        stood = (state as? Bundle)?.takeIf { it.containsKey("key") }?.let { it.getLong("key") to it.getInt("above") }
    }

    private fun shown(measured: Measured) = paces[measured.row.key]?.shown ?: measured

    /** Tells what is in sight, and whether it is away from the newest message. */
    private fun look() {
        val low = height - paddingBottom; var newest = 0L
        for (i in 0 until manager.childCount) (manager.getChildAt(i) as RowView).let { view -> view.measured?.row?.let { val last = it.ids.lastOrNull() ?: it.id; if (!it.early && last > newest && view.top + min(view.height, sliver) / 2 < low && view.bottom > paddingTop) newest = last } }
        if (newest > 0) actions.seen(newest)
        val below = if (rows.all.isEmpty()) 0 else manager.findViewByPosition(0)?.let { it.bottom - low } ?: Int.MAX_VALUE
        val now = if (below > dp(44f)) true else if (below <= dp(12f)) false else far
        if (now != far) { far = now; onFar(now) }
    }

    fun inSight(): Set<Long> {
        val low = height - paddingBottom; val all = HashSet<Long>()
        for (i in 0 until manager.childCount) (manager.getChildAt(i) as RowView).let { view -> view.measured?.row?.let { if (it.kind == Row.Kind.Message && !it.early && view.top + min(view.height, sliver) / 2 < low && view.bottom > paddingTop) all += it.ids } }
        return all
    }

    fun toNewest() {
        stopScroll(); fresh = false
        // From far away it doesn't pass everything on the way.
        if (manager.findFirstVisibleItemPosition() > 14) manager.scrollToPositionWithOffset(12, 0)
        post { smoothScrollToPosition(0) }
    }

    /** Brings the message to the middle and lights it up, or its beginning to the top when it is longer than the screen. False if it isn't among the rows. */
    fun go(id: Long): Boolean {
        val at = rows.all.indexOfFirst { id in it.row.ids && it.row.kind == Row.Kind.Message }; if (at < 0) return false
        stopScroll(); fresh = false
        val view = manager.findViewByPosition(at); val room = height - paddingTop - paddingBottom; val high = rows.all[at].height; val above = if (high > room) room - high - dp(60f).toInt() else (room - high) / 2
        if (view != null) smoothScrollBy(0, view.bottom - (height - paddingBottom - above)) else manager.scrollToPositionWithOffset(at, above)
        lit = rows.all[at].row.key
        ValueAnimator.ofFloat(1f, 0f).apply { duration = 1_400; startDelay = 150; light = 1f; addUpdateListener { light = it.animatedValue as Float; invalidate() }; start() }
        return true
    }

    private fun difference(old: List<Measured>, new: List<Measured>) = DiffUtil.calculateDiff(object : DiffUtil.Callback() {
        override fun getOldListSize() = old.size
        override fun getNewListSize() = new.size
        override fun areItemsTheSame(a: Int, b: Int) = old[a].row.key == new[b].row.key
        override fun areContentsTheSame(a: Int, b: Int) = old[a] === new[b]
    }, false)

    // ---- what is drawn under and over the rows ----

    private val day by lazy { DayCapsule() }
    private fun sayDay() = day.show()
    private val name = Paint(Paint.ANTI_ALIAS_FLAG).apply { textAlign = Paint.Align.CENTER; typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL) }
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG); private val sign = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND }

    private inner class Under : ItemDecoration() {
        private val seen = ArrayList<RowView>()
        /** Where faces are right now, from top to bottom. */
        private val shown = ArrayList<ClosedFloatingPointRange<Float>>()
        fun face(y: Float) = shown.any { y in it }
        override fun onDraw(canvas: Canvas, list: RecyclerView, state: State) {
            val skin = skin ?: return; seen.clear()
            // Also those that are on their way out, which the layout doesn't know any more.
            for (i in 0 until childCount) (getChildAt(i) as RowView).let { view ->
                val measured = view.measured ?: return@let; seen += view
                if (!view.away && !view.hidden) skin.draw(canvas, measured, view.bubble ?: measured.bubble, view.x, view.y, view.alpha, if (measured.row.key == lit) light else 0f)
                if (view.translationX != 0f) mark(canvas, view, measured)
                picked?.let { if (canBePicked(measured.row)) pick(canvas, view, measured, measured.row.key in it) }
            }
            faces(canvas)
        }

        /** Beside the last of several messages by the same person, and in sight as long as one of them is. */
        private fun faces(canvas: Canvas) {
            val drawing = by ?: return; seen.sortByDescending { it.y }; shown.clear(); var i = 0
            while (i < seen.size) {
                val low = seen[i++]; val measured = low.measured!!; val face = measured.row.face ?: continue; var top = low
                while (!top.measured!!.row.first && i < seen.size && seen[i].measured!!.row.let { it.face != null && it.kind == Row.Kind.Message }) top = seen[i++]
                val floor = height - paddingBottom - dp(6f); val end = if (measured.row.last) low.y + (low.bubble ?: measured.bubble).bottom else floor; val start = top.measured!!.let { if (it.row.first) top.y + it.bubble.top else Float.NEGATIVE_INFINITY }
                val size = dp(28f); val y = max(min(end, floor) - size, min(start, end - size))
                val x = if (drawing.rtl) width - dp(8f) - size else dp(8f); shown += (y - dp(6f))..(y + size + dp(6f))
                if (low.alpha < 1f) canvas.saveLayerAlpha(x, y, x + size, y + size, (low.alpha * 255).toInt())
                drawing.faces.draw(canvas, face, face.photo?.let { photos.of(it, size.toInt()) }, x, y, size)
                if (low.alpha < 1f) canvas.restore()
            }
        }

        /** The arrow beside a message that is pulled to answer it. */
        private fun mark(canvas: Canvas, view: RowView, measured: Measured) {
            val rtl = by?.rtl == true; val on = min(1f, abs(view.translationX) / PULL / density); val x = if (rtl) dp(28f) else width - dp(28f); val y = view.y + (measured.bubble.top + measured.bubble.bottom) / 2; val size = dp(16f) * on
            val saved = canvas.save(); if (rtl) canvas.scale(-1f, 1f, x, y)
            fill.color = 0x787880.faded((on * 0x33).toInt()); canvas.drawCircle(x, y, size, fill)
            sign.color = by?.colors?.text?.toArgb() ?: 0; sign.alpha = (on * 200).toInt(); sign.strokeWidth = dp(1.7f); val u = dp(1f) * on
            canvas.drawLine(x - 6 * u, y - u, x - 2 * u, y - 5 * u, sign); canvas.drawLine(x - 6 * u, y - u, x - 2 * u, y + 3 * u, sign); canvas.drawLine(x - 6 * u, y - u, x + 2 * u, y - u, sign); canvas.drawArc(x - 2 * u, y - u, x + 6 * u, y + 7 * u, -90f, 90f, false, sign); canvas.restoreToCount(saved)
        }

        /** On the side where the bubble isn't, so that nothing has to move. */
        private fun pick(canvas: Canvas, view: RowView, measured: Measured, on: Boolean) {
            val drawing = by ?: return; val left = measured.row.out != drawing.rtl; val x = if (left) dp(20f) else width - dp(20f); val y = view.y + (measured.bubble.top + measured.bubble.bottom) / 2; val accent = drawing.colors.accent.toArgb()
            if (on) { fill.color = accent.faded(26); canvas.drawRect(0f, view.y + measured.bubble.top - dp(1f), width.toFloat(), view.y + measured.bubble.bottom + dp(1f), fill) }
            fill.color = if (on) accent else drawing.colors.raised.toArgb(); canvas.drawCircle(x, y, dp(11f), fill)
            sign.strokeWidth = dp(1.6f); sign.color = if (on) accent else drawing.colors.faint.toArgb(); canvas.drawCircle(x, y, dp(11f), sign)
            if (on) { sign.color = 0xFFFFFFFF.toInt(); sign.strokeWidth = dp(2f); canvas.drawLine(x - dp(4.6f), y + dp(0.2f), x - dp(1.4f), y + dp(3.4f), sign); canvas.drawLine(x - dp(1.4f), y + dp(3.4f), x + dp(4.8f), y - dp(3.4f), sign) }
        }

        override fun onDrawOver(canvas: Canvas, list: RecyclerView, state: State) = day.draw(canvas)
    }

    /** Which day it is at the top, while someone scrolls. */
    private inner class DayCapsule {
        private var alpha = 0f; private var to = 0f
        private val fade = ValueAnimator().apply { addUpdateListener { alpha = it.animatedValue as Float; invalidate() } }
        private fun go(on: Float, after: Long, time: Long) { if (to == on) return; to = on; fade.cancel(); fade.setFloatValues(alpha, on); fade.startDelay = after; fade.duration = time; fade.start() }
        fun show() = go(1f, 0, 120)
        fun hide() = go(0f, 500, 250)
        fun draw(canvas: Canvas) {
            val drawing = by ?: return; if (alpha == 0f) return
            val y = paddingTop + dp(16f); var text = ""; var top = Float.MAX_VALUE
            for (i in 0 until childCount) (getChildAt(i) as RowView).let { view ->
                val row = view.measured?.row ?: return@let
                // The line that says it is there itself.
                if (row.kind == Row.Kind.Day && abs(view.y + view.height / 2 - y) < dp(26f)) return
                if (row.day.isNotEmpty() && view.y + view.height > y && view.y < top) { top = view.y; text = row.day }
            }
            if (text.isEmpty()) return
            name.textSize = drawing.sp(12f); val wide = name.measureText(text) / 2 + dp(10f); val high = drawing.sp(11f); val x = width / 2f
            fill.color = drawing.colors.raised.toArgb(); fill.alpha = (alpha * 235).toInt(); canvas.drawRoundRect(x - wide, y - high, x + wide, y + high, high, high, fill)
            sign.color = drawing.colors.edge.toArgb(); sign.alpha = (sign.alpha * alpha).toInt(); sign.strokeWidth = dp(0.7f); canvas.drawRoundRect(x - wide, y - high, x + wide, y + high, high, high, sign)
            name.color = drawing.colors.quiet.toArgb(); name.alpha = (name.alpha * alpha).toInt(); canvas.drawText(text, x, y - (name.ascent() + name.descent()) / 2, name)
        }
    }

    /** Asked for once each. When one is here, everything in sight is drawn again. */
    val photos = object : Drawing.Photos {
        private val asked = HashSet<Pair<Any, Int>>()
        /** How often each couldn't be had. */
        private val vain = HashMap<Pair<Any, Int>, Int>()
        private fun again() { invalidate(); for (i in 0 until childCount) getChildAt(i).invalidate() }
        override val context: Context get() = this@MessageList.context
        override fun of(source: Any, pixels: Int): Bitmap? {
            val all = pictures() ?: return null; all.here(source, pixels)?.let { return it }
            if (asked.add(source to pixels)) work.launch {
                val what = source to pixels; val got = all.get(source, pixels) != null; if (got) { vain -= what; again() }
                // Not again with every picture of the screen, when it can't be had or has fewer pixels than it says. Each time later, since some are gone for good.
                val back = all.back.value; if (all.here(source, pixels) == null) all.rest(15_000L shl min(vain[what] ?: 0, 5))
                asked -= what
                // Those in sight ask for it again when they are drawn.
                if (!got) { if (all.back.value == back) vain[what] = (vain[what] ?: 0) + 1 else vain -= what; again() }
            }
            return all.tiny(source)
        }
        override val live: Live get() = this@MessageList.live
    }

    /** What goes on right now. Only a drawing again of the rows in sight that it can be about. */
    var live = Live()
        set(value) { if (field == value) return; field = value; for (i in 0 until childCount) (getChildAt(i) as RowView).let { view -> view.measured?.row?.let { if (it.files.isNotEmpty() || it.pictures.isNotEmpty() || it.buttons.isNotEmpty()) view.invalidate() } } }

    // ---- touching ----

    private fun hold(view: RowView): Boolean {
        val drawing = by ?: return false; val skin = skin ?: return false; val measured = view.measured ?: return false
        if (picked != null) { if (canBePicked(measured.row)) actions.pick(measured.row); return true }
        val bubble = measured.bubble; val at = IntArray(2).also(::getLocationInWindow)
        val x = view.x; val y = view.y; val letters = view.letters
        val place = androidx.compose.ui.geometry.Rect(at[0] + x + bubble.left, at[1] + y + bubble.top, at[0] + x + bubble.right, at[1] + y + bubble.bottom)
        actions.hold(Held(measured.row, place) { canvas ->
            // Drawn where it stood in the list, so that the light on it is the same.
            val saved = canvas.save(); canvas.translate(-x - bubble.left, -y - bubble.top); canvas.clipRect(x, y + bubble.top, x + measured.width, y + bubble.bottom + dp(1f))
            skin.draw(canvas, measured, bubble, x, y); canvas.translate(x, y); drawing.draw(canvas, measured, bubble, letters, photos); canvas.restoreToCount(saved)
        })
        held = measured.row.key
        return true
    }

    private fun touch(view: RowView, spot: Spot?) { val row = view.measured?.row ?: return; if (picked != null) { if (canBePicked(row)) actions.pick(row) } else if (row.failed) actions.retry(row) else if (spot != null) actions.touch(row, spot) }

    private fun twice(view: RowView): Boolean { val row = view.measured?.row ?: return false; if (picked != null || row.id <= 0 || row.kind != Row.Kind.Message || !actions.twice(row)) return false; view.performHapticFeedback(HapticFeedbackConstants.CONFIRM); return true }

    /** A message pulled to the left is answered, or to the right where that is the way back. */
    private inner class Pull : SimpleOnItemTouchListener() {
        private val slop = ViewConfiguration.get(context).scaledTouchSlop; private var view: RowView? = null; private var from = Offset.Zero; private var active = false; private var far = false
        /** The voice message that is played, when that is what the finger is on. */
        private var sound: Attached? = null
        private val way get() = if (by?.rtl == true) -1 else 1
        override fun onInterceptTouchEvent(list: RecyclerView, event: MotionEvent): Boolean {
            if (picked != null) { view = null; return false }
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { active = false; sound = null; from = Offset(event.x, event.y); view = (findChildViewUnder(event.x, event.y) as? RowView)?.takeIf { it.measured?.row?.let { row -> row.id > 0 && row.kind == Row.Kind.Message } == true }
                    view?.let { on -> sound = on.measured?.let { by?.into(it, event.x - on.x, event.y - on.y) }?.first?.takeIf { it.key == live.playing?.key } } }
                MotionEvent.ACTION_POINTER_DOWN -> view = null
                MotionEvent.ACTION_MOVE -> {
                    val dx = (event.x - from.x) * way; val dy = abs(event.y - from.y)
                    if (sound != null && abs(dx) > slop && dy < abs(dx)) { active = true; parent.requestDisallowInterceptTouchEvent(true); return true }
                    if (dy > slop || dx > slop) view = null
                    if (view != null && -dx > slop && -dx > 1.7f * dy && scrollState == SCROLL_STATE_IDLE) { active = true; far = false; from = Offset(event.x, event.y); parent.requestDisallowInterceptTouchEvent(true); return true }
                }
            }
            return false
        }
        override fun onTouchEvent(list: RecyclerView, event: MotionEvent) {
            val view = view ?: return; if (!active) return
            sound?.let { file ->
                val measured = view.measured
                if (event.actionMasked == MotionEvent.ACTION_MOVE && measured != null) by?.along(measured, file, event.x - view.x)?.let { actions.seek(file, it) }
                if (event.actionMasked == MotionEvent.ACTION_UP || event.actionMasked == MotionEvent.ACTION_CANCEL) { active = false; sound = null }
                return
            }
            when (event.actionMasked) {
                MotionEvent.ACTION_MOVE -> {
                    val by = max(0f, (from.x - event.x) * way); val edge = dp(PULL); view.translationX = -(if (by < edge) by else edge + (by - edge) * 0.2f) * way; invalidate()
                    if (by > edge != far) { far = by > edge; view.performHapticFeedback(if (far) HapticFeedbackConstants.GESTURE_START else HapticFeedbackConstants.GESTURE_END) }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    active = false; if (far && event.actionMasked == MotionEvent.ACTION_UP) view.measured?.let { actions.reply(it.row) }
                    view.animate().translationX(0f).setDuration(240).setUpdateListener { invalidate() }
                }
            }
        }
    }

    private inner class Rows : Adapter<Holder>() {
        var all = emptyList<Measured>()
        override fun getItemCount() = all.size
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) = Holder(RowView(parent.context, photos, ::touch, ::twice, ::hold, under::face) { (row, spot) -> if (picked == null) actions.touch(row, spot) else if (canBePicked(row)) actions.pick(row) }.apply { layoutParams = LayoutParams(-1, -2) })
        override fun onBindViewHolder(holder: Holder, position: Int) {
            val measured = all[position]; val view = holder.view
            view.drawing = by; view.measured = shown(measured); view.hidden = held == measured.row.key; paces[measured.row.key]?.let { view.letters = it.letters }; mark(view)
        }
        // One that has just left the screen comes back as it was.
        override fun onViewAttachedToWindow(holder: Holder) { val view = holder.view; mark(view); view.hidden = held != null && held == view.measured?.row?.key }
        override fun onViewRecycled(holder: Holder) { holder.view.animate().cancel(); holder.view.translationX = 0f }
    }

    private companion object { const val NEAR = 15; const val PULL = 56f; val NEWEST = Long.MIN_VALUE to 0 }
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

internal class RowView(context: Context, private val photos: Drawing.Photos, private val onTouch: (RowView, Spot?) -> Unit, private val onTwice: (RowView) -> Boolean, private val onHold: (RowView) -> Boolean, /** Whether a face is drawn at that height of the list. */ private val onFace: (Float) -> Boolean, private val onSpot: (Pair<Row, Spot>) -> Unit) : View(context) {
    var drawing: Drawing? = null
        set(value) { if (field !== value) { field = value; invalidate() } }
    /** While it is on its way to its own size. */
    var bubble: Bubble? = null
        set(value) { if (field != value) { field = value; invalidate() } }
    /** Drawn above the whole window for now, by the motion or by the screen. */
    var away = false
        set(value) { if (field != value) { field = value; invalidate() } }
    var hidden = false
        set(value) { if (field != value) { field = value; invalidate() } }
    /** Of an answer that isn't shown to its end yet. */
    var letters = 0f
        set(value) { if (field != value) { field = value; if (measured?.end != null) invalidate() } }
    /** All of it can be touched, also beside the bubble, and no part of it is for itself. */
    var whole = false
    private var spot: Spot? = null
    private var ids = emptyList<Int>()
    var measured: Measured? = null
        set(value) {
            if (field === value) return
            val resize = field?.height != value?.height
            field = value; val row = value?.row; contentDescription = row?.spoken
            isClickable = row?.kind == Row.Kind.Message; isLongClickable = isClickable
            // A screen reader can't point at a part of a drawing. It offers them as actions of the row.
            ids.forEach { ViewCompat.removeAccessibilityAction(this, it) }
            ids = row?.touches.orEmpty().map { (words, spot) -> ViewCompat.addAccessibilityAction(this, words) { _, _ -> onSpot(row!! to spot); true } }
            if (resize) requestLayout()
            invalidate()
        }
    init { setOnLongClickListener { onHold(this) } }
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) = setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), measured?.height ?: 0)
    override fun onDraw(canvas: Canvas) { if (!away && !hidden) paint(canvas) }
    /** All but the fill of the bubble. */
    fun paint(canvas: Canvas) { measured?.let { drawing?.draw(canvas, it, bubble ?: it.bubble, letters, photos) } }

    /** When the last tap was, and where. */
    private var last = 0L; private var lastAt = Offset.Zero; private var down = Offset.Zero

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            down = Offset(event.x, event.y)
            val measured = measured ?: return false; val drawing = drawing ?: return false
            if (whole) { spot = null; return super.onTouchEvent(event) }
            spot = drawing.spot(measured, event.x, event.y).takeUnless { it == Spot.Face && !onFace(y + event.y) }
            // Beside the bubble is nothing to touch.
            if (spot == null && !drawing.touches(measured, event.x, event.y)) return false
        }
        return super.onTouchEvent(event)
    }
    override fun performClick(): Boolean {
        super.performClick(); val at = spot; spot = null; val now = SystemClock.uptimeMillis()
        if (at == null && now - last < ViewConfiguration.getDoubleTapTimeout() && (down - lastAt).getDistance() < ViewConfiguration.get(context).scaledDoubleTapSlop && onTwice(this)) { last = 0; return true }
        last = now; lastAt = down; onTouch(this, at); return true
    }
}
