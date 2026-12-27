package chat.inline.timeline

import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.core.graphics.ColorUtils
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * The fills of the bubbles. One light lies over the whole list, and each bubble shows the part of it that it is in, so they
 * change a little while they move. That is why the list draws them and not the rows: what a row draws is kept, and a row
 * that only moves isn't drawn again.
 */
internal class Skin(private val drawing: Drawing) {
    private class Side(colors: Pair<Color, Color>) { val top = colors.first.toArgb(); val bottom = colors.second.toArgb(); val fill = Paint(Paint.ANTI_ALIAS_FLAG); val plain = Paint(Paint.ANTI_ALIAS_FLAG) }
    private val out = Side(drawing.colors.outgoing); private val other = Side(drawing.colors.incoming); private val failed = Side(drawing.colors.failed to drawing.colors.failed)
    private val field = drawing.colors.raised.toArgb(); private val flash = Paint(Paint.ANTI_ALIAS_FLAG)
    private val round = drawing.dp(18f); private val right = tail(round, 1f); private val left = tail(round, -1f)
    private var high = 0f

    fun over(high: Int) {
        if (this.high == high.toFloat()) return
        this.high = high.toFloat(); for (side in listOf(out, other, failed)) side.fill.shader = LinearGradient(0f, 0f, 0f, this.high, side.top, side.bottom, Shader.TileMode.CLAMP)
    }

    /** The row's upper left corner is at [x] and [y] of the list. [lit]: someone was brought here. */
    fun draw(canvas: Canvas, measured: Measured, bubble: Bubble, x: Float, y: Float, alpha: Float = 1f, lit: Float = 0f) {
        if (measured.bare) return
        val row = measured.row; val side = if (row.failed) failed else if (row.out) out else other; val a = (alpha * 255).toInt()
        val l = x + bubble.left; val t = y + bubble.top; val r = x + bubble.right; val b = y + bubble.bottom; val round = min(round, min(r - l, b - t) / 2)
        // The light hardly changes over a tail. One color keeps its shape the same picture on every frame.
        val low = ColorUtils.blendARGB(side.top, side.bottom, if (high > 0) (b / high).coerceIn(0f, 1f) else 1f); val on = ColorUtils.blendARGB(field, low, bubble.color)
        side.plain.color = on; side.plain.alpha = a; side.fill.alpha = a
        canvas.drawRoundRect(l, t, r, b, round, round, if (bubble.color < 1f) side.plain else side.fill)
        if (row.last && round == this.round) { val saved = canvas.save(); canvas.translate(if (row.out) r else l, b); canvas.drawPath(if (row.out) right else left, side.plain); canvas.restoreToCount(saved) }
        if (lit > 0f) { flash.color = if (row.out) -1 else drawing.colors.accent.toArgb(); flash.alpha = (lit * 70).toInt(); canvas.drawRoundRect(l, t, r, b, round, round, flash) }
    }

    /** The iPhone app's, from the corner of the bubble, in units of its radius. */
    private fun tail(radius: Float, way: Float) = Path().apply {
        fun x(v: Float) = v * way * radius
        fun y(v: Float) = v * radius
        fun toward(from: Pair<Float, Float>, to: Pair<Float, Float>, by: Float): Pair<Float, Float> { val d = hypot(to.first - from.first, to.second - from.second); return from.first + (to.first - from.first) / d * by to from.second + (to.second - from.second) / d * by }
        val tip = 0.335f to -0.005f; val before = toward(tip, 0f to -0.165f, 0.02f); val after = toward(tip, 0.09f to 0f, 0.02f)
        val notch = -0.38f to -1f + sqrt(1f - 0.62f * 0.62f); val under = -0.15f to -0.01f; val soft = min(0.075f, hypot(under.first - notch.first, under.second - notch.second) * 0.9f); val into = toward(notch, under, soft)
        val angle = atan2(notch.second + 1f, notch.first + 1f) + soft; val end = -1f + cos(angle) to -1f + sin(angle)
        moveTo(x(0f), y(-1f)); lineTo(x(0f), y(-0.78f)); cubicTo(x(0f), y(-0.3705f), x(0f), y(-0.165f), x(before.first), y(before.second)); quadTo(x(tip.first), y(tip.second), x(after.first), y(after.second))
        cubicTo(x(0.09f), y(0f), x(under.first), y(under.second), x(into.first), y(into.second)); quadTo(x(notch.first), y(notch.second), x(end.first), y(end.second)); lineTo(x(-1f), y(-1f)); close()
    }
}
