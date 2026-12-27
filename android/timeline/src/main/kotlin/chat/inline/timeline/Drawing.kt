package chat.inline.timeline

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.BlendMode
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import android.graphics.Typeface
import android.graphics.text.LineBreaker
import android.text.Layout
import android.text.Spannable
import android.text.SpannableString
import android.text.StaticLayout
import android.text.TextPaint
import android.text.TextUtils
import android.text.style.BackgroundColorSpan
import android.text.style.CharacterStyle
import android.text.style.ForegroundColorSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.text.style.UnderlineSpan
import androidx.compose.ui.graphics.toArgb
import androidx.core.graphics.ColorUtils
import chat.inline.ui.Colors
import chat.inline.ui.Face
import chat.inline.ui.FacePaint
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** A row with everything worked out that drawing needs. Made on any thread. */
class Measured internal constructor(
    val row: Row, val width: Int, val height: Int, internal val bubble: Bubble, internal val parts: List<Part>, /** The time, and how far its top is above the bubble's end. */ internal val time: StaticLayout?, internal val timeUp: Float,
    /** For one that isn't shown to its end yet. */ internal val end: End? = null,
) {
    /** There is no bubble behind it. */
    internal val bare get() = row.kind != Row.Kind.Message || row.emoji > 0
}

/** The last line of an answer that is shown so far, and the letters of the whole answer it goes from and to. */
internal class End(val part: Int, val line: Int, val from: Int, val to: Int)

/** The edges of a bubble in its row, and how far it is from the color of the field for writing to its own. */
internal data class Bubble(val left: Float, val top: Float, val right: Float, val bottom: Float, val color: Float = 1f)

/** Something in a bubble, by its place from the bubble's left and the row's top. */
internal sealed class Part { abstract val y: Float; abstract val high: Float }
internal class Name(val layout: StaticLayout, val x: Float, override val y: Float) : Part() { override val high = layout.height.toFloat() }
internal class Text(val piece: Piece, val layout: StaticLayout, val lead: StaticLayout?, val leadX: Float, val x: Float, override val y: Float, val box: Box, val boxWidth: Float, override val high: Float = layout.height.toFloat()) : Part()
internal enum class Box { None, Inset, Bar }
internal class Quoted(val quote: Quote, val name: StaticLayout, val text: StaticLayout, override val y: Float, override val high: Float) : Part()
internal class Pictured(val picture: Picture, val wide: Float, override val y: Float, override val high: Float, val length: StaticLayout?) : Part()
internal class Filed(val file: Attached, val title: StaticLayout, val under: StaticLayout, override val y: Float, override val high: Float) : Part()
internal class Chip(val reaction: Reaction, val x: Float, val y: Float, val wide: Float, val emoji: StaticLayout, val count: StaticLayout?)
internal class Chips(val all: List<Chip>, override val y: Float, override val high: Float) : Part()
internal class Thread(val replies: Replies, val title: StaticLayout?, val text: StaticLayout, override val y: Float, override val high: Float) : Part()

/** What a finger is on in a row. */
sealed interface Spot {
    data class Link(val to: String) : Spot
    data class Quote(val id: Long) : Spot
    data class Reaction(val emoji: String) : Spot
    data class Replies(val chat: Long) : Spot
    data class Picture(val picture: chat.inline.timeline.Picture) : Spot
    data object Face : Spot
}

/** Measures and draws rows with Android's own text, for our list's rows. The bubbles are the iPhone app's, number by number. */
class Drawing(internal val colors: Colors, private val density: Float, fontScale: Float) {
    internal fun dp(value: Float) = value * density
    private val scale = density * fontScale
    private val medium = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    private fun paint(size: Float, color: Int, face: Typeface = Typeface.DEFAULT) = TextPaint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply { textSize = size * scale; this.color = color; typeface = face }
    internal fun fill(color: Int) = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color }

    /** The paints of one side: bubbles of one's own are white on blue. */
    private inner class Ink(val out: Boolean) {
        val text = if (out) WHITE else colors.text.toArgb(); val soft = if (out) 0xB3FFFFFF.toInt() else if (colors.dark) 0xB3FFFFFF.toInt() else 0x94000000.toInt(); val link = if (out) WHITE else colors.accent.toArgb()
        val body = paint(16f, text); val title = paint(18f, text, medium); val code = paint(13.5f, text, Typeface.MONOSPACE); val small = paint(13f, soft); val time = paint(11f, soft)
        val name = paint(13f, text, medium); val line = paint(13f, if (out) 0xD9FFFFFF.toInt() else text); val more = paint(14.5f, text, medium); val count = paint(13f, if (out) WHITE else colors.accent.toArgb(), medium)
        val inset = fill(if (out) 0x24FFFFFF else if (colors.dark) 0x1FFFFFFF else 0x11000000); val bar = fill(if (out) WHITE else soft)
        val chip = fill(if (out) 0x33FFFFFF else ColorUtils.setAlphaComponent(colors.accent.toArgb(), if (colors.dark) 0x3D else 0x24)); val mine = fill(if (out) WHITE else colors.accent.toArgb()); val mineCount = if (out) colors.outgoing.second.toArgb() else WHITE
        val sign = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = dp(1.3f); strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND; color = soft }
        val all = listOf(body, title, code, small, time)
    }
    private val outgoing = Ink(true); private val incoming = Ink(false)
    private fun ink(row: Row) = if (row.out && row.kind == Row.Kind.Message) outgoing else incoming
    private val sender = paint(13f, colors.quiet.toArgb(), medium); private val between = paint(12f, colors.quiet.toArgb()); private val band = paint(12f, if (colors.dark) 0xB8FFFFFF.toInt() else 0x99000000.toInt(), medium)
    private val bandFill = fill(if (colors.dark) 0x14FFFFFF else 0x0D000000); private val note = fill(if (colors.dark) 0x3D767680 else 0x1F767680); private val pill = fill(0x99000000.toInt()); private val white = paint(11f, WHITE)
    private val emoji = paint(19f, WHITE); private val dot = fill(colors.accent.toArgb()); private val dotOut = fill(WHITE)
    private val quoteInk = HashMap<Int, Pair<TextPaint, Paint>>()
    private fun quoteInk(color: Int) = synchronized(quoteInk) { quoteInk.getOrPut(color) { paint(13f, color, medium) to fill(color) } }
    internal val faces = FacePaint(colors.dark)

    // ---- measuring ----

    private fun build(text: CharSequence, paint: TextPaint, width: Int, lines: Int = Int.MAX_VALUE, at: Layout.Alignment = Layout.Alignment.ALIGN_NORMAL) = StaticLayout.Builder.obtain(text, 0, text.length, paint, maxOf(1, width))
        .setIncludePad(false).setUseLineSpacingFromFallbacks(true).setBreakStrategy(LineBreaker.BREAK_STRATEGY_SIMPLE).setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE).setAlignment(at)
        .apply { if (lines != Int.MAX_VALUE) { setMaxLines(lines); setEllipsize(TextUtils.TruncateAt.END) } }.build()
    /** Lines of both directions stand at both sides of the width they are given, so they get no more than they need. */
    private fun snug(text: CharSequence, paint: TextPaint, width: Int, lines: Int = Int.MAX_VALUE): StaticLayout {
        val layout = build(text, paint, width, lines)
        return if ((1 until layout.lineCount).any { layout.getParagraphDirection(it) != layout.getParagraphDirection(0) }) build(text, paint, minOf(width, ceil(layout.widest()).toInt() + 1), lines) else layout
    }
    private fun StaticLayout.widest(): Float { var w = 0f; for (i in 0 until lineCount) w = maxOf(w, getLineWidth(i)); return w }
    /** Right-to-left text starts at the far side of the width it was given. */
    private fun StaticLayout.start(): Float { var x = Float.MAX_VALUE; for (i in 0 until lineCount) x = minOf(x, getLineLeft(i)); return if (lineCount == 0) 0f else x }

    private fun styled(piece: Piece, ink: Ink): CharSequence = if (piece.marks.isEmpty()) piece.text else SpannableString(piece.text).apply {
        for (mark in piece.marks) for (span in spans(mark.kind, ink)) setSpan(span, mark.start, mark.end, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    private fun spans(kind: Mark.Kind, ink: Ink): List<CharacterStyle> = when (kind) {
        Mark.Kind.Bold -> listOf(StyleSpan(Typeface.BOLD)); Mark.Kind.Italic -> listOf(StyleSpan(Typeface.ITALIC)); Mark.Kind.Underline -> listOf(UnderlineSpan()); Mark.Kind.Strike -> listOf(StrikethroughSpan())
        Mark.Kind.Code -> listOf(TypefaceSpan("monospace"), BackgroundColorSpan(ink.inset.color)); Mark.Kind.Link -> if (ink.out) listOf(UnderlineSpan()) else listOf(ForegroundColorSpan(ink.link))
    }

    /** [before] lends the layouts of the pieces that are the same, so that a growing answer costs one piece and not all. */
    fun measure(row: Row, width: Int, before: Measured? = null): Measured {
        if (before != null && before.width == width && before.row == row) return before
        return when (row.kind) { Row.Kind.Message -> if (row.emoji > 0) large(row, width) else message(row, width, before?.takeIf { it.width == width && it.row.out == row.out }); else -> between(row, width) }
    }

    private fun between(row: Row, width: Int): Measured {
        val text = build(row.time, if (row.kind == Row.Kind.Unread) band else between, width - dp(48f).toInt(), if (row.kind == Row.Kind.Note) 4 else 1, Layout.Alignment.ALIGN_CENTER)
        val high = when (row.kind) { Row.Kind.Day -> dp(44f); Row.Kind.Unread -> dp(42f); else -> text.height + dp(20f) }
        val wide = text.widest(); val left = (width - wide) / 2
        return Measured(row, width, high.roundToInt(), Bubble(left, 0f, left + wide, high), emptyList(), text, (high + text.height) / 2)
    }

    /** How far above its bubble a row starts, and where the bubble is from. */
    private fun above(row: Row) = if (row.sender != null) dp(9f) + dp(16f) * (scale / density) + dp(2f) else dp(if (row.first) 6f else 1.5f)
    private fun side(row: Row) = if (row.face != null) dp(41f) else dp(10f)
    private fun name(row: Row, width: Int) = row.sender?.let { val layout = build(it, sender, width - dp(80f).toInt(), 1); Name(layout, dp(4f) + dp(8f), dp(9f)) }
    private fun time(row: Row, ink: Ink) = build(row.time, ink.time, (dp(260f)).toInt(), 1)
    /** The time, and beside it what became of the message. */
    private fun StaticLayout.withState(row: Row) = widest() + if (row.out && row.state != null) dp(14f) else 0f

    private fun large(row: Row, width: Int): Measured {
        val size = when (row.emoji) { 1 -> 72f; 2, 3 -> 60f; else -> 32f }
        // Emoji don't get larger with the phone's text: they are pictures here.
        val layout = snug(row.pieces[0].text, TextPaint(Paint.ANTI_ALIAS_FLAG).apply { textSize = dp(size) }, (width - dp(80f)).toInt()); val time = time(row, outgoing)
        val top = above(row); val parts = ArrayList<Part>(3); name(row, width)?.let { parts += it }
        parts += Text(row.pieces[0], layout, null, 0f, 0f, top, Box.None, layout.widest())
        var y = top + layout.height; var wide = maxOf(layout.widest(), time.withState(row) + dp(12f))
        if (row.reactions.isNotEmpty()) { val chips = chips(row, incoming, y + dp(6f), width - dp(80f), 0f, 0f); parts += chips; y += dp(6f) + chips.high; wide = maxOf(wide, chips.all.maxOf { it.x + it.wide }) }
        val left = if (row.out) width - side(row) - wide else side(row)
        // The time stands on a dark pill in the corner of the emoji.
        return Measured(row, width, ceil(y).toInt(), Bubble(left, top, left + wide, y), parts, time, y - (top + layout.height - time.height - dp(3f)))
    }

    private fun message(row: Row, width: Int, before: Measured?): Measured {
        val ink = ink(row); val lent = before?.parts.orEmpty().filterIsInstance<Text>(); val lane = width - dp(16f) - if (row.face != null) dp(31f) else 0f
        val pad = dp(12f); val top = above(row); val parts = ArrayList<Part>(row.pieces.size + 5); name(row, width)?.let { parts += it }
        var inner = min(lane * 0.9f, dp(600f)) - 2 * pad; var used = 0f; var y = top + dp(8f)

        row.quote?.let { quote ->
            val color = if (row.out) WHITE else Face.color(quote.seed); val name = build(quote.name, quoteInk(color).first, (inner - dp(18f)).toInt(), 1); val text = build(quote.text, ink.line, (inner - dp(18f)).toInt(), 1)
            val high = name.height + text.height + dp(7f)
            parts += Quoted(quote, name, text, y - dp(1f), high); used = max(used, max(name.widest(), text.widest()) + dp(18f)); y += high + dp(5f)
        }
        row.picture?.let { picture ->
            // It fills the bubble up to a thin edge.
            val most = min(min(lane * 0.9f, dp(280f)), dp(600f)) - dp(2f); val by = min(1f, min(most / (picture.width * density), dp(400f) / (picture.height * density)))
            val wide = (picture.width * density * by).coerceIn(min(dp(180f), most), most); val high = (wide * picture.height / picture.width.coerceAtLeast(1)).coerceIn(dp(60f), dp(400f))
            if (parts.none { it is Quoted }) y = top + dp(1f)
            parts += Pictured(picture, wide, y, high, picture.length?.let { build(it, white, dp(100f).toInt(), 1) }); inner = wide + dp(2f) - 2 * pad; used = inner; y += high + dp(7f)
        }
        row.file?.let { file ->
            val room = (inner - dp(50f)).toInt(); val title = build(file.title, ink.more, room, 1); val under = build(file.under, ink.small, room, 1); val high = dp(40f)
            parts += Filed(file, title, under, y + dp(1f), high); used = max(used, max(title.widest(), under.widest()) + dp(50f)); y += high + dp(6f)
        }

        val same = row.pieces.mapIndexed { i, piece -> lent.getOrNull(i)?.takeIf { it.piece == piece } }
        val leads = row.pieces.mapIndexed { i, piece -> piece.lead?.let { same[i]?.lead ?: build(it, ink.body, inner.toInt(), 1) } }
        // The widest number of a list makes room for all of them.
        val room = HashMap<Int, Float>()
        for ((i, piece) in row.pieces.withIndex()) leads[i]?.let { room[piece.depth] = maxOf(room[piece.depth] ?: dp(20f), it.widest() + dp(6f)) }
        for ((i, piece) in row.pieces.withIndex()) {
            val leadX = dp(16f) * piece.depth; val box = when (piece.kind) { Piece.Kind.Code -> Box.Inset; Piece.Kind.Quote -> Box.Bar; else -> Box.None }; val edge = if (box == Box.Inset) dp(8f) else 0f
            val indent = leadX + (if (piece.lead != null) room.getValue(piece.depth) else 0f) + (if (piece.kind == Piece.Kind.Quote) dp(10f) else 0f)
            val paint = when (piece.kind) { Piece.Kind.Body, Piece.Kind.Quote -> ink.body; Piece.Kind.Title -> ink.title; Piece.Kind.Small -> ink.small; Piece.Kind.Code -> ink.code }
            val space = (inner - indent - 2 * edge).toInt(); val layout = same[i]?.takeIf { it.x == indent + edge && row.picture == before?.row?.picture }?.layout ?: snug(styled(piece, ink), paint, space)
            val wide = layout.widest() + indent + 2 * edge
            parts += Text(piece, layout, leads[i], leadX, indent + edge, y + edge, box, wide); used = max(used, wide); y += layout.height + 2 * edge + dp(4f)
        }
        val time = time(row, ink); return finish(row, width, inner, used, parts, y, time)
    }

    /**
     * What stands under the text: reactions, the thread, and the time. That is on the last line if there is room beside it.
     * [y] is where the next part would go.
     */
    private fun finish(row: Row, width: Int, inner: Float, wide: Float, parts: MutableList<Part>, from: Float, time: StaticLayout, end: End? = null, fixed: Bubble? = null): Measured {
        val ink = ink(row); var used = wide; var y = from; val timeWide = time.withState(row)
        var beside = 0f; var base = 0f; var room = 0f
        if (row.reactions.isNotEmpty()) {
            val chips = chips(row, ink, y + dp(2f), inner, dp(6f) + timeWide, used); parts += chips; used = max(used, chips.all.maxOf { it.x + it.wide }); y += chips.high + dp(6f)
            val last = chips.all.last(); beside = last.x + last.wide; base = last.y + dp(32f) - dp(3f); room = 1f
        }
        row.replies?.let { replies ->
            val space = (inner - dp(22f) - faces(replies.faces.size) - dp(16f)).toInt(); val title = replies.title?.let { build(it, ink.more, space, 1) }; val text = build(replies.text, if (title == null) ink.more else ink.small, space, 1); val high = dp(if (title == null) 36f else 52f)
            parts += Thread(replies, title, text, y + dp(2f), high); used = max(used, max(dp(190f), max(title?.widest() ?: 0f, text.widest()) + dp(22f) + faces(replies.faces.size) + dp(16f))).coerceAtMost(inner); y += high + dp(6f); room = 0f
        }
        val last = parts.lastOrNull()
        if (last is Text && last.box == Box.None) {
            val line = end?.line ?: (last.layout.lineCount - 1)
            // Right-to-left text ends where the time stands.
            if (last.layout.getParagraphDirection(line) == Layout.DIR_LEFT_TO_RIGHT) { beside = last.x + last.layout.getLineWidth(line); base = last.y + last.layout.getLineBaseline(line); room = 1f }
        }
        val alone = last is Pictured
        val bottom: Float; val timeY: Float
        if (alone) { timeY = y - dp(7f) - time.height - dp(8f); bottom = y - dp(6f) }
        else if (room > 0 && beside + dp(6f) + timeWide <= inner) {
            used = max(used, beside + dp(6f) + timeWide); timeY = base - time.getLineBaseline(0); bottom = y + dp(4f)
        } else { used = max(used, timeWide); timeY = y - dp(if (last is Text) 1f else 0f); bottom = timeY + time.height + dp(6f) }
        val low = max(bottom, above(row) + dp(36f)); val shift = if (low > bottom && parts.none { it is Pictured }) (low - bottom) / 2 else 0f
        val placed = if (shift > 0) parts.map { it.at(it.y + if (it is Name) 0f else shift) } else parts
        val whole = used + dp(24f); val left = fixed?.left ?: if (row.out) width - side(row) - whole else side(row)
        return Measured(row, width, ceil(low).toInt(), Bubble(left, above(row), fixed?.right ?: (left + whole), ceil(low)), placed, time, ceil(low) - timeY - shift, end)
    }
    private fun faces(count: Int) = if (count == 0) 0f else dp(20f + (count - 1) * 12f) + dp(8f)

    private fun chips(row: Row, ink: Ink, top: Float, inner: Float, room: Float, used: Float): Chips {
        val all = ArrayList<Chip>(); var x = 0f; var y = top
        row.reactions.forEach { reaction ->
            val sign = build(reaction.emoji, emoji, dp(60f).toInt(), 1); val count = if (reaction.faces.isEmpty()) build("${reaction.count}", ink.count, dp(60f).toInt(), 1) else null
            val wide = dp(7f) + sign.widest() + dp(4f) + (count?.let { it.widest() + dp(8f) } ?: (dp(26f + (reaction.faces.size - 1) * 18f) + dp(3f)))
            if (x > 0 && x + wide > inner) { x = 0f; y += dp(36f) }
            all += Chip(reaction, x, y, wide, sign, count); x += wide + dp(4f)
        }
        return Chips(all, top, y + dp(32f) - top)
    }

    private fun Part.at(y: Float, high: Float = this.high): Part = when (this) {
        is Name -> Name(layout, x, y); is Text -> Text(piece, layout, lead, leadX, x, y, box, boxWidth, high); is Quoted -> Quoted(quote, name, text, y, high); is Pictured -> Pictured(picture, wide, y, high, length)
        is Filed -> Filed(file, title, under, y, high); is Chips -> Chips(all.map { Chip(it.reaction, it.x, it.y + y - this.y, it.wide, it.emoji, it.count) }, y, high); is Thread -> Thread(replies, title, text, y, high)
    }

    /** The row with as many whole lines as [letters] need. What stands under the text moves up. */
    internal fun upTo(measured: Measured, letters: Int): Measured {
        val texts = measured.parts.filterIsInstance<Text>(); var from = 0
        if (measured.bare || texts.sumOf { it.piece.text.length + 1 } - 1 <= letters) return measured
        val parts = ArrayList<Part>(measured.parts.size)
        for (part in measured.parts) {
            if (part !is Text) { parts += part; continue }
            if (from + part.piece.text.length <= letters) { parts += part; from += part.piece.text.length + 1; continue }
            val line = part.layout.getLineForOffset((letters - from).coerceAtLeast(0)); val high = part.layout.getLineBottom(line).toFloat(); val edge = if (part.box == Box.Inset) dp(8f) else 0f
            val end = End(parts.size, line, from + part.layout.getLineStart(line), from + part.layout.getLineEnd(line)); parts += part.at(part.y, high)
            return finish(measured.row, measured.width, measured.bubble.right - measured.bubble.left - dp(24f), 0f, parts, part.y + high + edge + dp(4f), measured.time!!, end, measured.bubble)
        }
        return measured
    }

    // ---- drawing ----

    /** All about the pictures of a row that are here so far. */
    internal interface Photos { fun of(source: Any, pixels: Int): Bitmap?; val context: Context }

    /**
     * Everything but the bubble's fill, which the list draws under all its rows. [bubble] is the row's own, or another one on
     * the way to it: the text starts at its left and top, the time stands in its corner, and there is only as much text as
     * fits. Of an answer that isn't shown to its end, [letters] are, and the last ones fade in.
     */
    internal fun draw(canvas: Canvas, measured: Measured, bubble: Bubble, letters: Float, photos: Photos) {
        val row = measured.row; if (row.kind != Row.Kind.Message) return between(canvas, measured)
        val ink = ink(row); val large = row.emoji > 0; val left = bubble.left + if (large) 0f else dp(12f)
        // On its way out of the field the text still has the field's color.
        if (bubble.color < 1f) ink.all.forEach { it.color = ColorUtils.blendARGB(incoming.text, ink.text, bubble.color) }
        val saved = canvas.save()
        if (bubble != measured.bubble) canvas.clipRect(bubble.left, 0f, bubble.right, bubble.bottom - measured.timeUp.coerceAtMost(dp(8f)))
        for ((i, part) in measured.parts.withIndex()) when (part) {
            is Name -> at(canvas, bubble.left + part.x - part.layout.start(), part.y) { part.layout.draw(canvas) }
            is Text -> {
                when (part.box) {
                    Box.None -> Unit
                    Box.Inset -> canvas.drawRoundRect(left, part.y - dp(8f), left + part.boxWidth, part.y + part.high + dp(8f), dp(8f), dp(8f), ink.inset)
                    Box.Bar -> canvas.drawRoundRect(left + part.x - dp(10f), part.y, left + part.x - dp(7f), part.y + part.high, dp(2f), dp(2f), ink.bar)
                }
                part.lead?.let { at(canvas, left + part.leadX, part.y) { it.draw(canvas) } }
                val x = if (large && row.out) bubble.right - part.boxWidth else left + part.x
                at(canvas, x - part.layout.start(), part.y) { if (measured.end?.part == i) part.layout.draw(canvas, measured.end, letters) else part.layout.draw(canvas) }
            }
            is Quoted -> quote(canvas, part, ink, left, bubble.right - dp(12f))
            is Pictured -> picture(canvas, part, bubble, measured, photos)
            is Filed -> file(canvas, part, ink, left)
            is Chips -> chips(canvas, part, ink, if (large && row.out) bubble.right - part.all.maxOf { it.x + it.wide } else left, large, photos)
            is Thread -> thread(canvas, part, ink, left, bubble.right - dp(12f), photos)
        }
        canvas.restoreToCount(saved)
        measured.time?.let { time ->
            val over = large || measured.parts.lastOrNull() is Pictured; val wide = time.withState(row); val y = bubble.bottom - measured.timeUp; val x = bubble.right - (if (large) dp(6f) else if (over) dp(14f) else dp(12f)) - wide
            if (over) canvas.drawRoundRect(x - dp(6f), y - dp(3f), x + wide + dp(6f), y + time.height + dp(3f), dp(20f), dp(20f), pill)
            // On the pill it is white for everybody.
            val was = time.paint.color; if (over) time.paint.color = WHITE; at(canvas, x, y) { time.draw(canvas) }; time.paint.color = was
            if (row.out && row.state != null) state(canvas, row.state, x + wide - dp(11f), y + time.getLineBaseline(0) - dp(4f), if (over) outgoing.sign.apply { color = WHITE } else ink.sign.apply { color = ink.soft })
        }
        if (bubble.color < 1f) ink.all.forEachIndexed { i, paint -> paint.color = if (i < 3) ink.text else ink.soft }
    }

    private fun between(canvas: Canvas, measured: Measured) {
        val text = measured.time ?: return; val high = measured.height.toFloat(); val y = (high - text.height) / 2
        if (measured.row.kind == Row.Kind.Unread) canvas.drawRect(0f, dp(6f), measured.width.toFloat(), high - dp(2f), bandFill)
        if (measured.row.kind == Row.Kind.Note) canvas.drawRoundRect(measured.bubble.left - dp(10f), y - dp(5f), measured.bubble.right + dp(10f), y + text.height + dp(5f), dp(11f), dp(11f), note)
        at(canvas, dp(24f), if (measured.row.kind == Row.Kind.Unread) y + dp(2f) else y) { text.draw(canvas) }
    }

    /** The clock, the check mark, or the exclamation mark. [y] is its middle. */
    private fun state(canvas: Canvas, state: Row.State, x: Float, y: Float, sign: Paint) = when (state) {
        Row.State.Sent -> { canvas.drawLine(x + dp(1.5f), y + dp(0.6f), x + dp(4f), y + dp(3f), sign); canvas.drawLine(x + dp(4f), y + dp(3f), x + dp(9.5f), y - dp(3.2f), sign) }
        Row.State.Sending -> { canvas.drawCircle(x + dp(5.5f), y, dp(4.2f), sign); canvas.drawLine(x + dp(5.5f), y - dp(2.2f), x + dp(5.5f), y, sign); canvas.drawLine(x + dp(5.5f), y, x + dp(7.2f), y + dp(0.8f), sign) }
        Row.State.Failed -> { canvas.drawCircle(x + dp(5.5f), y, dp(4.6f), sign); canvas.drawLine(x + dp(5.5f), y - dp(2.2f), x + dp(5.5f), y + dp(0.4f), sign); canvas.drawPoint(x + dp(5.5f), y + dp(2.4f), sign) }
    }

    private fun quote(canvas: Canvas, part: Quoted, ink: Ink, left: Float, right: Float) {
        val (name, bar) = quoteInk(if (ink.out) WHITE else Face.color(part.quote.seed)); val from = left - dp(4f); val to = right + dp(4f); val was = bar.alpha
        bar.alpha = if (ink.out) 0x21 else if (colors.dark) 0x26 else 0x17; canvas.drawRoundRect(from, part.y, to, part.y + part.high, dp(8f), dp(8f), bar); bar.alpha = was
        val saved = canvas.save(); canvas.clipRect(from, part.y, from + dp(3.5f), part.y + part.high); canvas.drawRoundRect(from, part.y, from + dp(16f), part.y + part.high, dp(8f), dp(8f), bar); canvas.restoreToCount(saved)
        at(canvas, from + dp(9f) - part.name.start(), part.y + dp(3f)) { part.name.draw(canvas) }; at(canvas, from + dp(9f) - part.text.start(), part.y + dp(3f) + part.name.height) { part.text.draw(canvas) }
    }

    private val place = Matrix(); private val photo = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private fun picture(canvas: Canvas, part: Pictured, bubble: Bubble, measured: Measured, photos: Photos) {
        val left = bubble.left + dp(1f); val right = left + part.wide; val bottom = part.y + part.high; val round = dp(17f)
        val bitmap = photos.of(part.picture.source, part.wide.toInt())
        if (bitmap == null) canvas.drawRoundRect(left, part.y, right, bottom, round, round, note)
        else {
            val by = max(part.wide / bitmap.width, part.high / bitmap.height); place.setScale(by, by); place.postTranslate(left + (part.wide - bitmap.width * by) / 2, part.y + (part.high - bitmap.height * by) / 2)
            photo.shader = BitmapShader(bitmap, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).also { it.setLocalMatrix(place) }
            canvas.drawRoundRect(left, part.y, right, bottom, round, round, photo)
            // Its corners are straight where something is above it or words follow.
            if (measured.parts.first() !== part) canvas.drawRect(left, part.y, right, part.y + round, photo)
            if (measured.parts.last() !== part) canvas.drawRect(left, bottom - round, right, bottom, photo)
        }
        part.length?.let { length ->
            val x = (left + right) / 2; val y = (part.y + bottom) / 2; canvas.drawCircle(x, y, dp(24f), pill)
            canvas.drawPath(Path().apply { moveTo(x - dp(6f), y - dp(9f)); lineTo(x + dp(10f), y); lineTo(x - dp(6f), y + dp(9f)); close() }, dotOut)
            canvas.drawRoundRect(left + dp(8f), part.y + dp(8f), left + dp(20f) + length.widest(), part.y + dp(14f) + length.height, dp(10f), dp(10f), pill); at(canvas, left + dp(14f), part.y + dp(11f)) { length.draw(canvas) }
        }
    }

    private fun file(canvas: Canvas, part: Filed, ink: Ink, left: Float) {
        canvas.drawCircle(left + dp(20f), part.y + dp(20f), dp(20f), if (ink.out) ink.chip else dot); val sign = Paint(outgoing.sign).apply { color = WHITE; strokeWidth = dp(1.8f) }; val x = left + dp(20f); val y = part.y + dp(20f)
        if (part.file.voice) for ((i, high) in floatArrayOf(4f, 9f, 6f, 10f, 5f).withIndex()) canvas.drawLine(x + dp((i - 2) * 4.5f), y - dp(high / 1.4f), x + dp((i - 2) * 4.5f), y + dp(high / 1.4f), sign)
        else { canvas.drawLine(x, y - dp(7f), x, y + dp(5f), sign); canvas.drawLine(x - dp(5f), y + dp(0.5f), x, y + dp(5.5f), sign); canvas.drawLine(x + dp(5f), y + dp(0.5f), x, y + dp(5.5f), sign); canvas.drawLine(x - dp(6f), y + dp(9f), x + dp(6f), y + dp(9f), sign) }
        val top = part.y + (part.high - part.title.height - part.under.height) / 2
        at(canvas, left + dp(50f), top) { part.title.draw(canvas) }; at(canvas, left + dp(50f), top + part.title.height) { part.under.draw(canvas) }
    }

    private fun chips(canvas: Canvas, part: Chips, ink: Ink, left: Float, bare: Boolean, photos: Photos) {
        val ink = if (bare) incoming else ink
        for (chip in part.all) {
            val x = left + chip.x; val mine = chip.reaction.mine
            canvas.drawRoundRect(x, chip.y, x + chip.wide, chip.y + dp(32f), dp(16f), dp(16f), if (mine) ink.mine else ink.chip)
            at(canvas, x + dp(7f), chip.y + (dp(32f) - chip.emoji.height) / 2) { chip.emoji.draw(canvas) }
            var next = x + dp(11f) + chip.emoji.widest()
            chip.count?.let { count -> val was = count.paint.color; if (mine) count.paint.color = ink.mineCount; at(canvas, next, chip.y + (dp(32f) - count.height) / 2) { count.draw(canvas) }; count.paint.color = was }
            for (face in chip.reaction.faces) { faces.draw(canvas, face, face.photo?.let { photos.of(it, dp(26f).toInt()) }, next, chip.y + dp(3f), dp(26f)); next += dp(18f) }
        }
    }

    private fun thread(canvas: Canvas, part: Thread, ink: Ink, left: Float, right: Float, photos: Photos) {
        canvas.drawRoundRect(left - dp(4f), part.y, right + dp(4f), part.y + part.high, dp(10f), dp(10f), ink.inset); var x = left + dp(5f); val middle = part.y + part.high / 2
        for (face in part.replies.faces) { faces.draw(canvas, face, face.photo?.let { photos.of(it, dp(20f).toInt()) }, x, middle - dp(10f), dp(20f)); x += dp(12f) }
        if (part.replies.faces.isNotEmpty()) x += dp(16f)
        val top = middle - ((part.title?.height ?: 0) + part.text.height) / 2f; part.title?.let { at(canvas, x, top) { it.draw(canvas) } }; at(canvas, x, top + (part.title?.height ?: 0)) { part.text.draw(canvas) }
        if (part.replies.new) canvas.drawCircle(right - dp(4f), middle, dp(4f), if (ink.out) dotOut else dot)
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

    // ---- touching ----

    internal fun touches(measured: Measured, x: Float, y: Float) = measured.row.kind == Row.Kind.Message && x >= measured.bubble.left - dp(4f) && x <= measured.bubble.right + dp(8f) && y >= measured.bubble.top - dp(2f)

    /** What is at a point of the row. */
    internal fun spot(measured: Measured, x: Float, y: Float): Spot? {
        val bubble = measured.bubble; if (measured.row.kind != Row.Kind.Message) return null
        if (measured.row.face != null && x < dp(40f)) return Spot.Face
        val large = measured.row.emoji > 0; val left = bubble.left + if (large) 0f else dp(12f)
        for (part in measured.parts) {
            if (y < part.y - dp(4f) || y >= part.y + part.high + dp(4f) || x < bubble.left || x > bubble.right) continue
            when (part) {
                is Quoted -> return Spot.Quote(part.quote.id)
                is Pictured -> return Spot.Picture(part.picture)
                is Filed -> part.file.link?.let { return Spot.Link(it) }
                is Thread -> return Spot.Replies(part.replies.chat)
                is Chips -> { val from = if (large && measured.row.out) bubble.right - part.all.maxOf { it.x + it.wide } else left; part.all.find { x >= from + it.x && x <= from + it.x + it.wide && y >= it.y && y <= it.y + dp(32f) }?.let { return Spot.Reaction(it.reaction.emoji) } }
                is Text -> {
                    val marks = part.piece.marks.filter { it.link != null }; val down = y - part.y
                    if (marks.isEmpty() || down < 0 || down >= part.high) continue
                    val across = x - (left + part.x - part.layout.start()); val line = part.layout.getLineForVertical(down.toInt())
                    if (across < part.layout.getLineLeft(line) || across > part.layout.getLineRight(line)) continue
                    val at = part.layout.getOffsetForHorizontal(line, across); marks.find { at >= it.start && at <= it.end }?.link?.let { return Spot.Link(it) }
                }
                is Name -> Unit
            }
        }
        return null
    }

    private inline fun at(canvas: Canvas, x: Float, y: Float, draw: () -> Unit) { val saved = canvas.save(); canvas.translate(x.roundToInt().toFloat(), y.roundToInt().toFloat()); draw(); canvas.restoreToCount(saved) }

    private companion object { const val WHITE = -1 }
}
