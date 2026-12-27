package chat.inline.timeline

import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.PixelFormat
import android.graphics.drawable.Drawable
import android.view.Choreographer
import android.view.ViewGroup
import androidx.recyclerview.widget.RecyclerView
import java.util.TreeMap
import kotlin.math.abs
import kotlin.math.exp

/**
 * How far something still is from its place. It goes there on a spring that doesn't bounce, the one the iPhone app and its
 * keyboard have. A push while it moves adds to the way that is left and keeps the speed, so nothing jerks or starts over.
 */
internal class Spring {
    var left = 0f; private set
    private var speed = 0f
    val resting get() = left == 0f && speed == 0f

    fun push(by: Float) { left += by }
    /** Goes along with another one, or with the difference of two. */
    fun follow(other: Spring, but: Spring? = null) { left = other.left - (but?.left ?: 0f); speed = other.speed - (but?.speed ?: 0f) }
    fun step(seconds: Float) {
        val pull = speed + STIFFNESS * left; val rest = exp(-STIFFNESS * seconds)
        left = (left + pull * seconds) * rest; speed = (speed - STIFFNESS * pull * seconds) * rest
        if (abs(left) < 0.3f && abs(speed) < 30f) { left = 0f; speed = 0f }
    }
    private companion object { const val STIFFNESS = 23.56f }
}

/**
 * Moves the rows from where they were to where a change has put them. All of them go by one clock, from the frame of the change
 * on. (Android's own waits two frames, then slides, then fades.) What moves is only drawn elsewhere: touches, the place in the list and scrolling don't wait for it.
 */
internal class Motion(private val list: RecyclerView, /** Goes by the same clock, until it says that it needs no more of it. */ private val along: (Float) -> Boolean) : RecyclerView.ItemAnimator(), Choreographer.FrameCallback {
    private class Move { val down = Spring(); val left = Spring(); val right = Spring(); val bottom = Spring(); val gone = Spring(); var over: Over? = null; /** In seconds, of the flight. */ var age = 0f
        val all = listOf(down, left, right, bottom, gone) }
    private class Was(val measured: Measured?) : ItemHolderInfo()

    /** For the next change: it isn't one to watch, as when the phone was turned. */
    var still = false
    /** For the next change: the row that was just written, and the field it was written in. */
    var sent: Pair<Long, Sent>? = null
    private val moves = LinkedHashMap<RecyclerView.ViewHolder, Move>()
    /** Of this change: the rows that stay, by their place in the list, and the ones that come in. */
    private val stays = TreeMap<Int, Move?>(); private val comes = ArrayList<RecyclerView.ViewHolder>()
    private var last = 0L; private var ticks = false

    private val RecyclerView.ViewHolder.row get() = (this as Holder).view
    /** RecyclerView keeps a row until as many are finished as were begun. */
    private fun move(holder: RecyclerView.ViewHolder): Move { moves[holder]?.let { dispatchAnimationFinished(holder); return it }; return Move().also { moves[holder] = it } }
    private fun rest(holder: RecyclerView.ViewHolder): Boolean { if (holder !in moves) dispatchAnimationFinished(holder) else move(holder); return false }

    override fun recordPreLayoutInformation(state: RecyclerView.State, holder: RecyclerView.ViewHolder, flags: Int, payloads: List<Any>): ItemHolderInfo = Was(holder.row.measured).apply { setFrom(holder) }

    override fun animatePersistence(holder: RecyclerView.ViewHolder, before: ItemHolderInfo, after: ItemHolderInfo): Boolean {
        val was = (before as? Was)?.measured?.bubble; val now = holder.row.measured?.bubble; val by = before.top - after.top
        if (still || was == null || now == null || by == 0 && was == now) rest(holder)
        // The upper edge of the bubble goes from where it was, also when a name was added above it.
        else move(holder).apply { down.push(by + was.top - now.top); left.push(was.left - now.left); right.push(was.right - now.right); bottom.push(was.bottom - was.top - now.bottom + now.top) }
        stays[holder.layoutPosition] = moves[holder]
        return false
    }
    /** The same view shows the row before and after. */
    override fun animateChange(old: RecyclerView.ViewHolder, new: RecyclerView.ViewHolder, before: ItemHolderInfo, after: ItemHolderInfo): Boolean {
        if (old !== new) rest(old)
        return animatePersistence(new, before, after)
    }
    override fun animateAppearance(holder: RecyclerView.ViewHolder, before: ItemHolderInfo?, after: ItemHolderInfo): Boolean {
        if (before != null) return animatePersistence(holder, before, after)
        if (still) return rest(holder)
        comes += holder; return false
    }
    override fun animateDisappearance(holder: RecyclerView.ViewHolder, before: ItemHolderInfo, after: ItemHolderInfo?): Boolean {
        if (still) return rest(holder)
        val view = holder.itemView
        if (after == null || (view.layoutParams as RecyclerView.LayoutParams).isItemRemoved) { view.offsetTopAndBottom(before.top - view.top); move(holder).apply { land(holder.row); gone.push(100f) } }
        else { view.layout(after.left, after.top, after.right, after.bottom); move(holder).down.push((before.top - after.top).toFloat()); stays[holder.layoutPosition] = moves[holder] }
        return false
    }

    /** The change is laid out. What comes in goes along with the row above it, so that nothing opens or closes between them. */
    fun begin() {
        for (holder in comes) {
            val above = stays.higherEntry(holder.layoutPosition); val beside = if (above != null) above.value else stays.lowerEntry(holder.layoutPosition)?.value
            val from = sent?.takeIf { it.first == holder.row.measured?.row?.key }?.second
            if (from != null) move(holder).fly(holder.row, from)
            else if (beside == null) rest(holder)
            else move(holder).down.follow(beside.down, beside.bottom.takeIf { above != null })
        }
        comes.clear(); stays.clear(); sent = null
        for ((holder, move) in moves) place(holder, move)
        if (moves.isNotEmpty()) { list.invalidate(); tick() }
    }
    fun tick() { if (!ticks) { ticks = true; last = 0; Choreographer.getInstance().postFrameCallback(this) } }
    fun stop() { ticks = false; Choreographer.getInstance().removeFrameCallback(this); endAnimations() }

    /** From the field, with the words where they were written, into the bubble. It is drawn above everything, as the field isn't part of the list. */
    private fun Move.fly(row: RowView, from: Sent) {
        val bubble = row.measured?.bubble ?: return; val dp = row.resources.displayMetrics.density
        val at = IntArray(2).also { list.getLocationInWindow(it) }; val start = from.text.top - 8 * dp
        // The words are at the side of the field from which they are read.
        val far = row.measured?.parts?.any { it is Text && it.text.rtl } == true
        down.push(start - at[1] - row.top - bubble.top); left.push((if (far) from.field.left else from.text.left - 12 * dp) - at[0] - bubble.left); right.push((if (far) from.text.right + 12 * dp else from.field.right) - at[0] - bubble.right); bottom.push(from.field.bottom - start - bubble.bottom + bubble.top)
        over = Over(row).also { (list.rootView as? ViewGroup)?.overlay?.add(it) }; row.away = true
    }

    /** Back in the list. */
    private fun Move.land(row: RowView) { over?.let { (list.rootView as? ViewGroup)?.overlay?.remove(it) }; over = null; row.away = false }

    private fun place(holder: RecyclerView.ViewHolder, move: Move) = holder.row.let { row ->
        row.translationY = move.down.left; row.alpha = if (move.gone.resting) 1f else move.gone.left / 100
        val to = row.measured?.bubble
        row.bubble = if (to == null || move.left.resting && move.right.resting && move.bottom.resting) null else Bubble(to.left + move.left.left, to.top, to.right + move.right.left, to.bottom + move.bottom.left, if (move.over == null) 1f else minOf(1f, move.age / 0.1f))
        move.over?.place()
    }

    override fun doFrame(now: Long) {
        // The first step is one frame long, whatever laying out has cost.
        val seconds = if (last == 0L) 1 / (list.display?.refreshRate ?: 60f) else (now - last) / 1e9f
        last = now
        val done = ArrayList<RecyclerView.ViewHolder>()
        for ((holder, move) in moves) { move.age += seconds; move.all.forEach { if (!it.resting) it.step(seconds) }; if (move.all.all { it.resting }) done += holder else place(holder, move) }
        done.forEach(::endAnimation)
        // The bubbles are the list's to draw.
        list.invalidate()
        val on = along(seconds)
        if (on || moves.isNotEmpty()) Choreographer.getInstance().postFrameCallback(this) else ticks = false
    }

    override fun endAnimation(holder: RecyclerView.ViewHolder) {
        val move = moves.remove(holder) ?: return
        move.land(holder.row)
        holder.row.apply { translationY = 0f; alpha = 1f; bubble = null }
        dispatchAnimationFinished(holder)
        if (moves.isEmpty()) dispatchAnimationsFinished()
    }
    override fun endAnimations() { moves.keys.toList().forEach(::endAnimation) }
    override fun isRunning() = moves.isNotEmpty()
    override fun runPendingAnimations() = Unit

    private inner class Over(private val row: RowView) : Drawable() {
        private val at = IntArray(2)
        fun place() { val root = list.rootView; setBounds(0, 0, root.width, root.height); invalidateSelf() }
        override fun draw(canvas: Canvas) {
            list.getLocationInWindow(at); val saved = canvas.save(); canvas.translate(at[0].toFloat(), at[1].toFloat())
            row.measured?.let { (list as? MessageList)?.skin?.draw(canvas, it, row.bubble ?: it.bubble, row.x, row.y) }; canvas.translate(row.x, row.y); row.paint(canvas); canvas.restoreToCount(saved)
        }
        override fun setAlpha(alpha: Int) = Unit
        override fun setColorFilter(filter: ColorFilter?) = Unit
        @Deprecated("Android asks for it") override fun getOpacity() = PixelFormat.TRANSLUCENT
    }
}
