package chat.inline.timeline

import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round

/** Where one of several pictures stands. */
internal data class Box4(val x: Float, val y: Float, val wide: Float, val high: Float)

/**
 * Places pictures that were sent together beside and under each other, as the iPhone app does. [shapes]: how wide each one
 * is for its height. [least] is the smallest that a side should be, and [gap] is what stays between two.
 */
internal fun album(shapes: List<Float>, wide: Float, high: Float, gap: Float, least: Float): List<Box4> {
    val r = shapes.map { if (it.isNaN() || it <= 0f) 1f else it.coerceIn(0.25f, 4f) }; if (r.isEmpty()) return emptyList()
    val avg = r.average().toFloat()
    fun broad(i: Int) = r[i] > 1.2f
    fun slim(i: Int) = r[i] < 0.8f
    fun square(i: Int) = !broad(i) && !slim(i)
    val all = when {
        r.size == 1 -> min(wide, high * r[0]).let { w -> listOf(Box4(0f, 0f, w, w / r[0])) }
        r.size > 4 || r.any { it > 2f } && r.size > 2 -> lines(r, avg, wide, high, gap, least)
        r.size == 2 -> two(r, avg, wide, high, gap, bothBroad = broad(0) && broad(1), bothSquare = square(0) && square(1))
        r.size == 3 -> if (slim(0)) {
            val third = min((high - gap) / 2, round(r[1] * (wide - gap) / (r[2] + r[1]))); val second = high - third - gap
            val right = max(least, min((wide - gap) / 2, round(min(third * r[2], second * r[1])))); val left = round(min(high * r[0], wide - gap - right))
            listOf(Box4(0f, 0f, left, high), Box4(left + gap, 0f, right, second), Box4(left + gap, second + gap, right, third))
        } else {
            val top = floor(min(wide / r[0], 0.66f * (high - gap))); val half = (wide - gap) / 2; val low = min(high - top - gap, round(min(half / r[1], half / r[2])))
            listOf(Box4(0f, 0f, wide, top), Box4(0f, top + gap, half, low), Box4(half + gap, top + gap, half, low))
        }
        broad(0) -> {
            val top = round(min(wide / r[0], 0.66f * (high - gap))); val room = wide - 2 * gap; val h = round(room / (r[1] + r[2] + r[3]))
            val left = max(least, min(0.4f * room, h * r[1])); val right = min(max(least, 0.33f * room), max(least, min(max(least, h * r[3]), room - left - least))); val low = max(least * 1.2f, min(high - top - gap, h))
            listOf(Box4(0f, 0f, wide, top), Box4(0f, top + gap, left, low), Box4(left + gap, top + gap, room - left - right, low), Box4(wide - right, top + gap, right, low))
        }
        else -> {
            val left = round(min(high * r[0], 0.6f * (wide - gap))); val w = round((high - 2 * gap) / (1 / r[1] + 1 / r[2] + 1 / r[3])); val right = max(least, min(wide - left - gap, w))
            val a = floor(w / r[1]); val b = floor(w / r[2])
            listOf(Box4(0f, 0f, left, high), Box4(left + gap, 0f, right, a), Box4(left + gap, a + gap, right, b), Box4(left + gap, a + b + 2 * gap, right, high - a - b - 2 * gap))
        }
    }
    val total = all.maxOf { it.y + it.high }; if (total <= high) return all
    val by = high / total; return all.map { Box4(it.x, it.y * by, it.wide, it.high * by) }
}

private fun two(r: List<Float>, avg: Float, wide: Float, high: Float, gap: Float, bothBroad: Boolean, bothSquare: Boolean): List<Box4> {
    val (a, b) = r
    if (bothBroad && avg > 1.4f * wide / high && b - a < 0.2f) { val h = floor(min(min(wide / a, wide / b), (high - gap) / 2)); return listOf(Box4(0f, 0f, wide, h), Box4(0f, h + gap, wide, h)) }
    if (bothBroad || bothSquare) { val w = (wide - gap) / 2; val h = floor(min(min(w / a, w / b), high)); return listOf(Box4(0f, 0f, w, h), Box4(w + gap, 0f, w, h)) }
    val room = wide - gap; val second = floor(max(0.3f * room, min(0.5f * room, round(room / a / (1 / a + 1 / b))))); val first = room - second; val h = floor(min(high, round(min(first / a, second / b))))
    return listOf(Box4(0f, 0f, first, h), Box4(first + gap, 0f, second, h))
}

/** Many of them: the way to break them into lines that comes nearest to a good height. */
private fun lines(shapes: List<Float>, avg: Float, wide: Float, high: Float, gap: Float, least: Float): List<Box4> {
    val r = shapes.map { (if (avg > 1.1f) max(1f, it) else min(1f, it)).coerceIn(0.6667f, 1.7f) }; val good = floor(wide / 3 * 4)
    fun height(from: Int, to: Int) = (wide - (to - from - 1) * gap) / r.subList(from, to).sum()
    var best: List<Int>? = null; var least4 = Float.MAX_VALUE
    fun tryOut(counts: List<Int>) {
        var from = 0; var sum = 0f; var thin = false
        for (count in counts) { val h = floor(height(from, from + count)); sum += h; if (h < least) thin = true; from += count }
        var score = abs(sum + gap * (counts.size - 1) - good)
        if (counts.zipWithNext().any { (a, b) -> a > b }) score *= 1.5f
        if (thin) score *= 1.5f
        if (score < least4) { least4 = score; best = counts }
    }
    fun split(left: Int, lines: Int, so: List<Int>) {
        if (lines == 0) { if (left == 0) tryOut(so); return }
        val most = if (so.size == 1 && lines == 2 && avg < 0.85f) 4 else 3
        for (count in 1..min(most, left - lines + 1)) split(left - count, lines - 1, so + count)
    }
    for (count in 2..4) if (count <= r.size) split(r.size, count, emptyList())
    val counts = best ?: r.chunked(3).map { it.size }
    val out = ArrayList<Box4>(r.size); var from = 0; var y = 0f
    for (count in counts) {
        val h = height(from, from + count); var x = 0f
        for (i in from until from + count) { val w = if (i == from + count - 1) wide - x else r[i] * h; out += Box4(x, y, w, h); x += w + gap }
        y += h + gap; from += count
    }
    return out
}

/** The bars of a voice message, each from 0 to 1. What is quiet everywhere is taken as nothing, and what is loudest as all. */
internal fun bars(loud: List<Float>, count: Int): FloatArray {
    if (count <= 0) return FloatArray(0)
    if (loud.isEmpty()) return FloatArray(count)
    val even = FloatArray(count) { i ->
        if (loud.size >= count) { val from = i * loud.size / count; val to = max(from + 1, (i + 1) * loud.size / count); var sum = 0f; for (k in from until to) sum += loud[k]; sum / (to - from) }
        else { val at = if (count == 1) 0f else i * (loud.size - 1f) / (count - 1); val low = at.toInt(); val next = min(low + 1, loud.size - 1); loud[low] + (loud[next] - loud[low]) * (at - low) }
    }
    val peak = even.max(); if (peak <= 0f) return FloatArray(count)
    val floor = max(0f, min(even.sortedArray()[(count - 1) / 10], peak - 0.2f))
    return FloatArray(count) { i -> val v = if (peak > floor) ((even[i] - floor) / (peak - floor)).coerceIn(0f, 1f) else 1f; (0.12f + 0.88f * v) * min(1f, peak / 0.15f) }
}
