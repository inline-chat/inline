package chat.inline.timeline

/**
 * How far an answer that comes in pieces is shown. Agents write by editing their message, a few words or lines at a time. Here
 * it runs on at the speed it comes in, and doesn't jump with every edit. The iPhone and Mac apps have the same pace.
 */
internal class Pace(var letters: Float, private var of: Int) {
    /** What the row shows for now, until a new line is reached. */
    var shown: Measured? = null
    /** Seconds since the last edit, and how long it takes from one to the next. */
    private var since = 0f; private var gap = 0.25f
    val finished get() = letters >= of

    fun grow(to: Int) { gap = gap * 0.6f + minOf(since, 2f) * 0.4f; since = 0f; of = to }
    fun step(seconds: Float) {
        since += seconds; val left = of - letters
        if (left <= 0) return
        // What is left is spread over the wait for the next edit. When that doesn't come, it was the last one.
        val time = if (since > gap * 1.5f) 0.3f else maxOf(0.12f, gap)
        letters = minOf(of.toFloat(), letters + maxOf(SLOWEST, left / time) * seconds)
    }
    val idle get() = finished && since > 1.6f

    private companion object { const val SLOWEST = 40f }
}

/** Everything a row says, and only that. */
internal val Row.text get() = pieces.joinToString("\n") { it.text }
