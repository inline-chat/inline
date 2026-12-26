package chat.inline.timeline

import android.graphics.Canvas
import android.graphics.Paint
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
import kotlin.math.ceil
import kotlin.math.roundToInt

/** A row with everything worked out that drawing needs. Made on any thread. */
class Measured internal constructor(val row: Row, val width: Int, val height: Int, internal val left: Float, internal val right: Float, internal val bottom: Float, internal val parts: List<Part>)

internal class Part(val piece: Piece?, val layout: StaticLayout, val lead: StaticLayout?, val leadX: Float, /** Where the text starts, from the left of the bubble. */ val x: Float, val y: Float, val box: Box, val boxWidth: Float)
internal enum class Box { None, Inset, Bar }

/** Measures and draws rows with Android's own text, for a view and for Compose alike. */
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
        return Measured(row, width, ceil(y + dp(8f)).toInt(), left, left + bubble, y + dp(4f), parts)
    }

    fun draw(canvas: Canvas, measured: Measured) {
        val left = measured.left + dp(12f); val round = dp(16f)
        canvas.drawRoundRect(measured.left, dp(2f), measured.right, measured.bottom, round, round, if (measured.row.out) outgoing else incoming)
        for ((i, part) in measured.parts.withIndex()) {
            val high = part.layout.height.toFloat()
            when (part.box) {
                Box.None -> Unit
                Box.Inset -> canvas.drawRoundRect(left, part.y - dp(8f), left + part.boxWidth, part.y + high + dp(8f), dp(8f), dp(8f), inset)
                Box.Bar -> canvas.drawRoundRect(left + part.x - dp(10f), part.y, left + part.x - dp(7f), part.y + high, dp(2f), dp(2f), bar)
            }
            part.lead?.let { at(canvas, left + part.leadX, part.y) { it.draw(canvas) } }
            val last = i == measured.parts.lastIndex
            val x = if (last) measured.right - dp(12f) - part.boxWidth else left + part.x
            at(canvas, x - part.layout.start(), part.y) { part.layout.draw(canvas) }
        }
    }

    /** The link at a point of the row. */
    fun link(measured: Measured, x: Float, y: Float): String? {
        for (part in measured.parts) {
            val marks = part.piece?.marks?.filter { it.link != null }.orEmpty(); val down = y - part.y
            if (marks.isEmpty() || down < 0 || down >= part.layout.height) continue
            val across = x - (measured.left + dp(12f) + part.x - part.layout.start()); val line = part.layout.getLineForVertical(down.toInt())
            if (across < part.layout.getLineLeft(line) || across > part.layout.getLineRight(line)) continue
            val at = part.layout.getOffsetForHorizontal(line, across)
            return marks.find { at >= it.start && at <= it.end }?.link
        }
        return null
    }

    private inline fun at(canvas: Canvas, x: Float, y: Float, draw: () -> Unit) { val saved = canvas.save(); canvas.translate(x.roundToInt().toFloat(), y.roundToInt().toFloat()); draw(); canvas.restoreToCount(saved) }
}
