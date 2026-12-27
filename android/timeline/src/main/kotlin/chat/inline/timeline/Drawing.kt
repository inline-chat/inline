package chat.inline.timeline

import android.graphics.BlendMode
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.text.LineBreaker
import android.text.Layout
import android.text.Spannable
import android.text.SpannableString
import android.text.StaticLayout
import android.text.TextPaint
import android.text.style.BackgroundColorSpan
import android.text.style.CharacterStyle
import android.text.style.ForegroundColorSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.text.style.UnderlineSpan
import androidx.core.graphics.ColorUtils
import kotlin.math.ceil
import kotlin.math.roundToInt

/** A row with everything worked out that drawing needs. Made on any thread. */
class Measured internal constructor(val row: Row, val width: Int, val height: Int, internal val bubble: Bubble, internal val parts: List<Part>, /** For one that isn't shown to its end yet. */ internal val end: End? = null)

/** The last line of an answer that is shown so far, and the letters of the whole answer it goes from and to. */
internal class End(val part: Int, val line: Int, val from: Int, val to: Int)

/** The edges of a bubble in its row, the upper one is always at the top, and how far it is from the color of the field for writing to its own. */
internal data class Bubble(val left: Float, val right: Float, val bottom: Float, val color: Float = 1f)

internal class Part(val piece: Piece?, val layout: StaticLayout, val lead: StaticLayout?, val leadX: Float, /** Where the text starts, from the left of the bubble. */ val x: Float, val y: Float, val box: Box, val boxWidth: Float, val high: Float = layout.height.toFloat())
internal enum class Box { None, Inset, Bar }

/** Measures and draws rows with Android's own text, for our list's rows. */
class Drawing(private val look: Look, private val density: Float, fontScale: Float) {
    private fun dp(value: Float) = value * density
    private val scale = density * fontScale
    private fun paint(size: Float, color: Int, face: Typeface = Typeface.DEFAULT) = TextPaint(Paint.ANTI_ALIAS_FLAG).apply { textSize = size * scale; this.color = color; typeface = face }
    private fun fill(color: Int) = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color }

    private val body = paint(look.body, look.text); private val title = paint(look.title, look.text, Typeface.DEFAULT_BOLD); private val code = paint(look.code, look.text, Typeface.MONOSPACE)
    private val small = paint(look.small, look.quiet); private val failed = paint(look.small, look.failed); private val name = paint(look.code, look.name, Typeface.DEFAULT_BOLD)
    private val incoming = fill(look.incoming); private val outgoing = fill(look.outgoing); private val inset = fill(look.inset); private val bar = fill(look.quiet)

    private fun build(text: CharSequence, paint: TextPaint, width: Int, lines: Int = Int.MAX_VALUE) = StaticLayout.Builder.obtain(text, 0, text.length, paint, maxOf(1, width))
        .setIncludePad(false).setUseLineSpacingFromFallbacks(true).setBreakStrategy(LineBreaker.BREAK_STRATEGY_SIMPLE).setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE).setMaxLines(lines).build()
    /** Lines of both directions stand at both sides of the width they are given, so they get no more than they need. */
    private fun snug(text: CharSequence, paint: TextPaint, width: Int): StaticLayout {
        val layout = build(text, paint, width)
        return if ((1 until layout.lineCount).any { layout.getParagraphDirection(it) != layout.getParagraphDirection(0) }) build(text, paint, minOf(width, ceil(layout.widest()).toInt() + 1)) else layout
    }
    private fun StaticLayout.widest(): Float { var w = 0f; for (i in 0 until lineCount) w = maxOf(w, getLineWidth(i)); return w }
    /** Right-to-left text starts at the far side of the width it was given. */
    private fun StaticLayout.start(): Float { var x = Float.MAX_VALUE; for (i in 0 until lineCount) x = minOf(x, getLineLeft(i)); return if (lineCount == 0) 0f else x }

    private fun styled(piece: Piece): CharSequence = if (piece.marks.isEmpty()) piece.text else SpannableString(piece.text).apply {
        for (mark in piece.marks) for (span in spans(mark.kind)) setSpan(span, mark.start, mark.end, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    private fun spans(kind: Mark.Kind): List<CharacterStyle> = when (kind) {
        Mark.Kind.Bold -> listOf(StyleSpan(Typeface.BOLD)); Mark.Kind.Italic -> listOf(StyleSpan(Typeface.ITALIC)); Mark.Kind.Underline -> listOf(UnderlineSpan()); Mark.Kind.Strike -> listOf(StrikethroughSpan())
        Mark.Kind.Code -> listOf(TypefaceSpan("monospace"), BackgroundColorSpan(look.inset)); Mark.Kind.Link -> listOf(ForegroundColorSpan(look.link))
    }

    /** [before] lends the layouts of the pieces that are the same, so that a growing answer costs one piece and not all. */
    fun measure(row: Row, width: Int, before: Measured? = null): Measured {
        if (before != null && before.width == width && before.row == row) return before
        val lent = before?.takeIf { it.width == width }?.parts.orEmpty()
        val padding = dp(12f); val inner = width - dp(24f) - dp(56f) - 2 * padding
        val parts = ArrayList<Part>(row.pieces.size + 3); var y = dp(8f); var used = 0f
        fun add(layout: StaticLayout, piece: Piece? = null, lead: StaticLayout? = null, leadX: Float = 0f, indent: Float = 0f, box: Box = Box.None) {
            val pad = if (box == Box.Inset) dp(8f) else 0f
            val wide = layout.widest() + indent + 2 * pad
            parts += Part(piece, layout, lead, leadX, indent + pad, y + pad, box, wide)
            used = maxOf(used, wide); y += layout.height + 2 * pad + dp(4f)
        }
        row.sender?.let { add(build(it, name, inner.toInt(), 1)) }
        val same = row.pieces.mapIndexed { i, piece -> lent.getOrNull(i + if (row.sender != null) 1 else 0)?.takeIf { it.piece == piece } }
        val leads = row.pieces.mapIndexed { i, piece -> piece.lead?.let { same[i]?.lead ?: build(it, body, inner.toInt(), 1) } }
        // The widest number of a list makes room for all of them.
        val room = HashMap<Int, Float>()
        for ((i, piece) in row.pieces.withIndex()) leads[i]?.let { room[piece.depth] = maxOf(room[piece.depth] ?: dp(20f), it.widest() + dp(6f)) }
        for ((i, piece) in row.pieces.withIndex()) {
            val leadX = dp(16f) * piece.depth
            val indent = leadX + (if (piece.lead != null) room.getValue(piece.depth) else 0f) + (if (piece.kind == Piece.Kind.Quote) dp(10f) else 0f)
            val box = when (piece.kind) { Piece.Kind.Code -> Box.Inset; Piece.Kind.Quote -> Box.Bar; else -> Box.None }
            val layout = same[i]?.takeIf { it.x == indent + if (box == Box.Inset) dp(8f) else 0f }?.layout
                ?: snug(styled(piece), when (piece.kind) { Piece.Kind.Body, Piece.Kind.Quote -> body; Piece.Kind.Title -> title; Piece.Kind.Small -> small; Piece.Kind.Code -> code }, (inner - indent - if (box == Box.Inset) dp(16f) else 0f).toInt())
            add(layout, piece, leads[i], leadX, indent, box)
        }
        if (row.reactions.isNotEmpty()) add(build(row.reactions.joinToString("   "), small, inner.toInt()), box = Box.Inset)
        add(build(row.note, if (row.failed) failed else small, inner.toInt(), 1))
        val bubble = used + 2 * padding; val left = if (row.out) width - dp(12f) - bubble else dp(12f)
        return Measured(row, width, ceil(y + dp(8f)).toInt(), Bubble(left, left + bubble, y + dp(4f)), parts)
    }

    /** The row with as many whole lines as [letters] need. What stands under the text moves up. */
    internal fun upTo(measured: Measured, letters: Int): Measured {
        var from = 0; var less = 0f; var end: End? = null; val parts = ArrayList<Part>(measured.parts.size)
        for (part in measured.parts) {
            val piece = part.piece
            if (piece == null) { parts += if (less == 0f) part else part.at(part.y - less); continue }
            val pad = if (part.box == Box.Inset) dp(8f) else 0f
            if (end != null) { less += part.high + 2 * pad + dp(4f); continue }
            if (from + piece.text.length <= letters) { parts += part; from += piece.text.length + 1; continue }
            val line = part.layout.getLineForOffset((letters - from).coerceAtLeast(0)); val high = part.layout.getLineBottom(line).toFloat()
            end = End(parts.size, line, from + part.layout.getLineStart(line), from + part.layout.getLineEnd(line)); less = part.high - high
            parts += part.at(part.y, high)
        }
        return if (end == null) measured else Measured(measured.row, measured.width, measured.height - less.roundToInt(), measured.bubble.copy(bottom = measured.bubble.bottom - less.roundToInt()), parts, end)
    }
    private fun Part.at(y: Float, high: Float = this.high) = Part(piece, layout, lead, leadX, x, y, box, boxWidth, high)

    /**
     * [bubble] is the row's own, or another one on the way to it: the text starts at its left, the time stands in its corner, and
     * there is only as much text as fits. Of an answer that isn't shown to its end, [letters] are, and the last ones fade in.
     */
    internal fun draw(canvas: Canvas, measured: Measured, bubble: Bubble, letters: Float) {
        val left = bubble.left + dp(12f); val round = dp(16f); val less = bubble.bottom - measured.bubble.bottom; val last = measured.parts.lastIndex
        val fill = if (measured.row.out) outgoing else incoming
        canvas.drawRoundRect(bubble.left, dp(2f), bubble.right, bubble.bottom, round, round, if (bubble.color == 1f) fill else fill(ColorUtils.blendARGB(look.incoming, fill.color, bubble.color)))
        val saved = canvas.save()
        if (bubble != measured.bubble) canvas.clipRect(bubble.left, dp(2f), bubble.right, measured.parts[last].y + less)
        for ((i, part) in measured.parts.withIndex()) {
            when (part.box) {
                Box.None -> Unit
                Box.Inset -> canvas.drawRoundRect(left, part.y - dp(8f), left + part.boxWidth, part.y + part.high + dp(8f), dp(8f), dp(8f), inset)
                Box.Bar -> canvas.drawRoundRect(left + part.x - dp(10f), part.y, left + part.x - dp(7f), part.y + part.high, dp(2f), dp(2f), bar)
            }
            part.lead?.let { at(canvas, left + part.leadX, part.y) { it.draw(canvas) } }
            if (i == last) canvas.restoreToCount(saved)
            val x = if (i == last) bubble.right - dp(12f) - part.boxWidth else left + part.x
            at(canvas, x - part.layout.start(), if (i == last) part.y + less else part.y) { if (measured.end?.part == i) part.layout.draw(canvas, measured.end, letters) else part.layout.draw(canvas) }
        }
    }
    private fun StaticLayout.draw(canvas: Canvas, end: End, letters: Float) {
        val top = getLineTop(end.line).toFloat(); val bottom = getLineBottom(end.line).toFloat(); val wide = width.toFloat()
        var saved = canvas.save(); canvas.clipRect(0f, 0f, wide, top); draw(canvas); canvas.restoreToCount(saved)
        // As far across the line as letters of it are shown, from the side it is read from.
        val ltr = getParagraphDirection(end.line) == Layout.DIR_LEFT_TO_RIGHT; val across = getLineWidth(end.line) * ((letters - end.from) / (end.to - end.from)).coerceIn(0f, 1f)
        val edge = if (ltr) getLineLeft(end.line) + across else getLineRight(end.line) - across; val soft = if (ltr) edge - dp(24f) else edge + dp(24f)
        saved = canvas.saveLayer(0f, top, wide, bottom, null); draw(canvas)
        fade.shader = LinearGradient(soft, 0f, edge, 0f, 0, 0xFF000000.toInt(), Shader.TileMode.CLAMP); canvas.drawRect(0f, top, wide, bottom, fade)
        canvas.restoreToCount(saved)
    }
    private val fade = Paint().apply { blendMode = BlendMode.DST_OUT }

    /** The link at a point of the row. */
    fun link(measured: Measured, x: Float, y: Float): String? {
        for (part in measured.parts) {
            val marks = part.piece?.marks?.filter { it.link != null }.orEmpty(); val down = y - part.y
            if (marks.isEmpty() || down < 0 || down >= part.high) continue
            val across = x - (measured.bubble.left + dp(12f) + part.x - part.layout.start()); val line = part.layout.getLineForVertical(down.toInt())
            if (across < part.layout.getLineLeft(line) || across > part.layout.getLineRight(line)) continue
            val at = part.layout.getOffsetForHorizontal(line, across)
            return marks.find { at >= it.start && at <= it.end }?.link
        }
        return null
    }

    private inline fun at(canvas: Canvas, x: Float, y: Float, draw: () -> Unit) { val saved = canvas.save(); canvas.translate(x.roundToInt().toFloat(), y.roundToInt().toFloat()); draw(); canvas.restoreToCount(saved) }
}
