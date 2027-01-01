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
import android.text.TextDirectionHeuristic
import android.text.TextDirectionHeuristics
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
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.sp
import chat.inline.ui.Colors
import chat.inline.ui.Face
import chat.inline.ui.FacePaint
import chat.inline.ui.blend
import chat.inline.ui.faded
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** A row with everything worked out that drawing needs. Made on any thread. */
class Measured internal constructor(
    val row: Row, val width: Int, val height: Int, internal val bubble: Bubble, internal val parts: List<Part>, /** The time, and how far its top is above the bubble's end. */ internal val time: Lines?, internal val timeUp: Float,
    /** For one that isn't shown to its end yet. */ internal val end: End? = null,
    /** How far from the start the time of what stands without a bubble ends, when it's someone else's. */ internal val timeEnd: Float = 0f,
) {
    /** There is no bubble behind it. */
    internal val bare = row.kind != Row.Kind.Message || row.large
    /** Large emoji: their time stands on the chat, where nothing dark is needed behind it. */
    internal val quiet = bare && row.kind == Row.Kind.Message && !row.sticker
}

/** The last line of an answer that is shown so far, and the letters of the whole answer it goes from and to. */
internal class End(val part: Int, val line: Int, val from: Int, val to: Int)

/** The edges of a bubble in its row, and how far it is from the color of the field for writing to its own. */
internal data class Bubble(val left: Float, val top: Float, val right: Float, val bottom: Float, val color: Float = 1f)

/** Text that is laid out. How wide its words are, and where they begin, is asked for with every picture and slow to find out. */
internal class Lines(val layout: StaticLayout) {
    val high = layout.height
    val wide: Float; /** Right-to-left text starts at the far side of the width it was given. */ val start: Float
    /** The side from which it is read. */
    val rtl = layout.lineCount > 0 && layout.getParagraphDirection(0) == Layout.DIR_RIGHT_TO_LEFT
    init { var most = 0f; var from = Float.MAX_VALUE; for (i in 0 until layout.lineCount) { most = max(most, layout.getLineWidth(i)); from = min(from, layout.getLineLeft(i)) }; wide = most; start = if (layout.lineCount == 0) 0f else from }
}

/** Something in a bubble, by its place from the side where its row begins, and from the row's top. [piece]: what of the row's words it shows. */
internal sealed class Part { abstract val y: Float; abstract val high: Float; open val piece: Piece? get() = null }
internal class Name(val text: Lines, val x: Float, override val y: Float) : Part() { override val high = text.high.toFloat() }
internal class Text(override val piece: Piece, val text: Lines, val lead: Lines?, val leadX: Float, val x: Float, override val y: Float, val box: Box, val boxWidth: Float, override val high: Float = text.high.toFloat()) : Part()
internal enum class Box { None, Inset, Bar }
internal class Quoted(val quote: Quote, val name: Lines, val text: Lines, override val y: Float, override val high: Float) : Part()
/** One picture. Its place is from the corner of what it is in. */
internal class Tile(val picture: Picture, val x: Float, val y: Float, val wide: Float, val high: Float, val length: Lines?) {
    /** How many pixels its shorter side has to have to fill the place. */
    val pixels = (min(picture.width, picture.height) * max(wide / max(1, picture.width), high / max(1, picture.height))).toInt().coerceAtLeast(1)
}
internal class Pictured(val tiles: List<Tile>, val x: Float, val wide: Float, override val y: Float, override val high: Float, override val piece: Piece? = null) : Part()
internal class Filed(val file: Attached, val title: Lines, val under: Lines, override val y: Float, override val high: Float) : Part()
internal class Voiced(val file: Attached, val bars: FloatArray, override val y: Float, override val high: Float) : Part()
internal class Carded(val card: Card, val title: Lines?, val under: Lines?, val tile: Tile?, val wide: Float, override val y: Float, override val high: Float) : Part()
internal class Button(val press: Press, val x: Float, val y: Float, val wide: Float, val high: Float, val text: Lines, val under: Lines?)
internal class Buttons(val all: List<Button>, override val y: Float, override val high: Float) : Part()
internal class Slot(val cell: Cell, val text: Lines, val x: Float, val y: Float)
internal class Tabled(override val piece: Piece, val slots: List<Slot>, /** The lines between its rows. */ val rules: List<Float>, val x: Float, val wide: Float, override val y: Float, override val high: Float) : Part()
internal class Ruled(override val piece: Piece, val x: Float, override val y: Float, override val high: Float) : Part()
internal class Chip(val reaction: Reaction, val x: Float, val y: Float, val wide: Float, val emoji: Lines, val count: Lines?)
internal class Chips(val all: List<Chip>, override val y: Float, override val high: Float) : Part()
internal class Thread(val replies: Replies, val title: Lines?, val text: Lines, override val y: Float, override val high: Float) : Part()

/** What a finger is on in a row. */
sealed interface Spot {
    data class Link(val to: String) : Spot
    data class Quote(val id: Long) : Spot
    data class Reaction(val emoji: String) : Spot
    data class Replies(val chat: Long) : Spot
    data class Picture(val picture: chat.inline.timeline.Picture) : Spot
    data class File(val file: Attached) : Spot
    data class Press(val press: chat.inline.timeline.Press) : Spot
    data class Fold(val fold: chat.inline.timeline.Fold) : Spot
    data object Face : Spot
    /** Those who have seen to it. */
    data object Ack : Spot
}

/**
 * Measures and draws rows with Android's own text, for our list's rows. The bubbles are the iPhone app's, number by number.
 * [rtl]: the phone's language is written from right to left, and all is the other way around. It is worked out as if it
 * weren't, and [turned] when it is drawn and touched.
 */
class Drawing(internal val colors: Colors, private val density: Density, internal val rtl: Boolean) {
    internal fun dp(value: Float) = value * density.density
    /** Large text grows less than small text does. */
    internal fun sp(value: Float) = with(density) { value.sp.toPx() }
    private val medium = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    private fun paint(size: Float, color: Int, face: Typeface = Typeface.DEFAULT) = TextPaint(Paint.ANTI_ALIAS_FLAG or Paint.SUBPIXEL_TEXT_FLAG).apply { textSize = sp(size); this.color = color; typeface = face }
    internal fun fill(color: Int) = Paint(Paint.ANTI_ALIAS_FLAG).apply { this.color = color }

    /** The paints of one side: bubbles of one's own are white on blue. */
    private inner class Ink(val out: Boolean) {
        val text = if (out) WHITE else colors.text.toArgb(); val soft = if (out) 0xB3FFFFFF.toInt() else if (colors.dark) 0xB3FFFFFF.toInt() else 0x94000000.toInt(); val link = if (out) WHITE else colors.accent.toArgb()
        val body = paint(16f, text); val title = paint(18f, text, medium); val code = paint(13.5f, text, Typeface.MONOSPACE); val small = paint(13f, soft); val time = paint(11f, soft)
        val name = paint(13f, text, medium); val line = paint(13f, if (out) 0xD9FFFFFF.toInt() else text); val more = paint(14.5f, text, medium); val count = paint(13f, if (out) WHITE else colors.accent.toArgb(), medium)
        val cell = paint(14f, text); val under = paint(12f, soft); val button = paint(14.5f, if (out) WHITE else colors.accent.toArgb(), medium); val main = paint(14.5f, if (out) colors.outgoing.second.toArgb() else WHITE, medium); val danger = paint(14.5f, if (out) WHITE else colors.danger.toArgb(), medium)
        val number = paint(13f, if (out) 0xE6FFFFFF.toInt() else soft).apply { fontFeatureSettings = "tnum" }; val sound = fill(text); val silence = fill(if (out) 0x6BFFFFFF else soft.faded((soft ushr 24) * 3 / 5)); val risk = fill(if (out) 0x33FFFFFF else colors.danger.toArgb().faded(0x24)); val rule = fill(if (out) 0x47FFFFFF else colors.line.toArgb())
        val inset = fill(if (out) 0x24FFFFFF else if (colors.dark) 0x1FFFFFFF else 0x11000000); val bar = fill(if (out) WHITE else soft)
        val chip = fill(if (out) 0x33FFFFFF else colors.accent.toArgb().faded(if (colors.dark) 0x3D else 0x24)); val mine = fill(if (out) WHITE else colors.accent.toArgb()); val mineCount = if (out) colors.outgoing.second.toArgb() else WHITE
        val sign = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = dp(1.3f); strokeCap = Paint.Cap.ROUND; strokeJoin = Paint.Join.ROUND; color = soft }
        val all = listOf(body, title, code, small, time)
    }
    private val outgoing = Ink(true); private val incoming = Ink(false)
    private fun ink(row: Row) = if (row.out && row.kind == Row.Kind.Message) outgoing else incoming
    private val sender = paint(13f, colors.quiet.toArgb(), medium); private val between = paint(12f, colors.quiet.toArgb()); private val band = paint(12f, if (colors.dark) 0xB8FFFFFF.toInt() else 0x99000000.toInt(), medium)
    private val bandFill = fill(if (colors.dark) 0x14FFFFFF else 0x0D000000); private val note = fill(if (colors.dark) 0x3D767680 else 0x1F767680); private val pill = fill(0x99000000.toInt()); private val quietPill = fill(colors.incoming.second.toArgb()); private val white = paint(11f, WHITE)
    private val emoji = paint(19f, WHITE); private val dot = fill(colors.accent.toArgb()); private val dotOut = fill(WHITE)
    /** In a sign that doesn't get larger with the phone's text. */
    private val few = paint(10f, WHITE, medium).apply { textSize = dp(10.5f) }; private val seen = fill(colors.text.toArgb().faded(0x17)); private val seenOut = fill(0x3DFFFFFF)
    private val quoteInk = HashMap<Int, Pair<TextPaint, Paint>>()
    private fun quoteInk(color: Int) = synchronized(quoteInk) { quoteInk.getOrPut(color) { paint(13f, color, medium) to fill(color) } }
    internal val faces = FacePaint(colors.dark)

    // ---- measuring ----

    /** Text goes the way it is written. What has no way, such as a number, goes the phone's. */
    private val content = if (rtl) TextDirectionHeuristics.FIRSTSTRONG_RTL else TextDirectionHeuristics.FIRSTSTRONG_LTR
    private fun build(text: CharSequence, paint: TextPaint, width: Int, lines: Int = Int.MAX_VALUE, at: Layout.Alignment = Layout.Alignment.ALIGN_NORMAL, way: TextDirectionHeuristic = content) = StaticLayout.Builder.obtain(text, 0, text.length, paint, maxOf(1, width))
        .setIncludePad(false).setUseLineSpacingFromFallbacks(true).setBreakStrategy(LineBreaker.BREAK_STRATEGY_SIMPLE).setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE).setAlignment(at)
        .setTextDirection(way)
        .apply { if (lines != Int.MAX_VALUE) { setMaxLines(lines); setEllipsize(TextUtils.TruncateAt.END) } }.build().let(::Lines)
    /** Lines of both directions stand at both sides of the width they are given, so they get no more than they need. */
    private fun snug(text: CharSequence, paint: TextPaint, width: Int, way: TextDirectionHeuristic = content): Lines {
        val all = build(text, paint, width, way = way); val layout = all.layout
        return if ((1 until layout.lineCount).any { layout.getParagraphDirection(it) != layout.getParagraphDirection(0) }) build(text, paint, minOf(width, ceil(all.wide).toInt() + 1), way = way) else all
    }

    /** Where something that is [wide] stands instead of at [x] of a bubble. */
    private fun turned(bubble: Bubble, x: Float, wide: Float, turn: Boolean = rtl) = if (turn) bubble.left + bubble.right - x - wide else x
    private fun left(row: Row, wide: Float, width: Int) = if (row.out != rtl) width - side(row) - wide else side(row)

    private fun styled(text: String, marks: List<Mark>, ink: Ink): CharSequence = if (marks.isEmpty()) text else SpannableString(text).apply {
        for (mark in marks) for (span in spans(mark.kind, ink)) setSpan(span, mark.start, mark.end, Spannable.SPAN_EXCLUSIVE_EXCLUSIVE)
    }
    private val added = if (colors.dark) 0xFF4CC86A.toInt() else 0xFF1E8E3E.toInt()
    private fun spans(kind: Mark.Kind, ink: Ink): List<CharacterStyle> = when (kind) {
        Mark.Kind.Bold -> listOf(StyleSpan(Typeface.BOLD)); Mark.Kind.Italic -> listOf(StyleSpan(Typeface.ITALIC)); Mark.Kind.Underline -> listOf(UnderlineSpan()); Mark.Kind.Strike -> listOf(StrikethroughSpan())
        Mark.Kind.Code -> listOf(TypefaceSpan("monospace"), BackgroundColorSpan(ink.inset.color)); Mark.Kind.Link -> if (ink.out) listOf(UnderlineSpan()) else listOf(ForegroundColorSpan(ink.link))
        Mark.Kind.Added -> listOf(ForegroundColorSpan(if (ink.out) WHITE else added)); Mark.Kind.Removed -> listOf(ForegroundColorSpan(if (ink.out) 0xB3FFFFFF.toInt() else colors.danger.toArgb()))
    }

    /** [before] lends the layouts of the pieces that are the same, so that a growing answer costs one piece and not all. */
    fun measure(row: Row, width: Int, before: Measured? = null): Measured {
        if (before != null && before.width == width && before.row == row) return before
        return when (row.kind) { Row.Kind.Message -> if (row.large) large(row, width) else message(row, width, before?.takeIf { it.width == width && it.row.out == row.out }); else -> between(row, width) }
    }

    private fun between(row: Row, width: Int): Measured {
        val text = build(row.time, if (row.kind == Row.Kind.Unread) band else between, width - dp(48f).toInt(), if (row.kind == Row.Kind.Note) 4 else 1, Layout.Alignment.ALIGN_CENTER)
        val high = when (row.kind) { Row.Kind.Day -> dp(44f); Row.Kind.Unread -> dp(42f); else -> text.high + dp(20f) }
        val wide = text.wide; val left = (width - wide) / 2
        return Measured(row, width, high.roundToInt(), Bubble(left, 0f, left + wide, high), emptyList(), text, (high + text.high) / 2)
    }

    /** How far above its bubble a row starts, and where the bubble is from. */
    private fun above(row: Row) = if (row.sender != null) dp(9f) + sp(16f) + dp(2f) else dp(if (row.first) 6f else 1.5f)
    private fun side(row: Row) = if (row.face != null) dp(41f) else dp(10f)
    private fun name(row: Row, width: Int) = row.sender?.let { val layout = build(it, sender, width - dp(80f).toInt(), 1); Name(layout, if (row.large) dp(4f) else dp(12f), dp(9f)) }
    private fun time(row: Row, ink: Ink) = build(row.time, ink.time, (dp(260f)).toInt(), 1)
    /** The time, and beside it what became of the message, and who has seen to it. */
    private fun Lines.withState(row: Row) = wide + (if (row.out && row.state != null) dp(14f) else 0f) + (row.acks?.let { dp(5f) + wide(it) } ?: 0f)
    private fun wide(acks: Acks) = if (acks.faces.isNotEmpty()) dp(28f + (acks.faces.size - 1) * 9f) else dp(19f) + few.measureText("${acks.count}")

    private fun large(row: Row, width: Int): Measured {
        // No bubble holds it together, so it stands further from the message before it than its own parts from each other.
        val head = if (row.sender == null) max(above(row), dp(12f)) else above(row); var top = head; val parts = ArrayList<Part>(4); name(row, width)?.let { parts += it }; val time = time(row, if (row.sticker) outgoing else incoming); val high: Float; val across: Float
        // There is no bubble, so both sides have the colors of one that isn't one's own.
        val quoted = row.quote?.let { quoted(it, incoming, Face.color(it.seed), min((width - dp(80f)), dp(320f)) - dp(18f), top) }
        quoted?.let { parts += it; top += it.high + dp(4f) }
        val foot = time.withState(row) + dp(12f); val footHigh = time.high + dp(6f); var under = false
        if (row.sticker) {
            val picture = row.pictures[0]; val by = min(dp(150f) / max(1, picture.width), dp(200f) / max(1, picture.height)); across = max(dp(96f), picture.width * by); high = max(dp(60f), picture.height * by)
            parts += Pictured(listOf(Tile(picture, 0f, 0f, across, high, null)), 0f, across, top, high)
        } else {
            val size = when (row.emoji) { 1 -> 72f; 2, 3 -> 60f; else -> 32f }
            // Emoji don't get larger with the phone's text: they are pictures here.
            val layout = snug(row.pieces[0].text, TextPaint(Paint.ANTI_ALIAS_FLAG).apply { textSize = dp(size) }, (width - dp(80f)).toInt()); across = layout.wide; high = layout.high.toFloat()
            parts += Text(row.pieces[0], layout, null, 0f, 0f, top, Box.None, layout.wide)
            // The time takes a corner of the last one, or goes under them when it would hide it.
            val last = layout.layout.lineCount - 1; val lastWide = layout.layout.getLineWidth(last); val lastHigh = (layout.layout.getLineBottom(last) - layout.layout.getLineTop(last)).toFloat()
            under = lastWide + foot > max(across, foot) && (foot >= lastWide * 0.9f || footHigh > lastHigh * 0.4f)
        }
        var y = top + high + if (under) footHigh + dp(4f) else 0f; val timeTop = y - footHigh + dp(3f); val wide = max(across, foot); var whole = wide
        if (row.reactions.isNotEmpty()) { val chips = chips(row, incoming, y + dp(6f), width - dp(80f), 0f, 0f); parts += chips; y += dp(6f) + chips.high; whole = max(whole, chips.all.maxOf { it.x + it.wide }) }
        quoted?.let { whole = max(whole, it.wide) }; val left = left(row, whole, width)
        return Measured(row, width, ceil(y).toInt(), Bubble(left, head, left + whole, y), parts, time, y - timeTop, timeEnd = if (under) foot else wide)
    }

    private fun quoted(quote: Quote, ink: Ink, color: Int, room: Float, y: Float): Quoted {
        val name = build(quote.name, quoteInk(color).first, room.toInt(), 1); val text = build(quote.text, ink.line, room.toInt(), 1)
        return Quoted(quote, name, text, y, name.high + text.high + dp(7f))
    }

    private fun message(row: Row, width: Int, before: Measured?): Measured {
        val ink = ink(row); val lent = before?.takeIf { it.row.pictures == row.pictures }?.parts.orEmpty().filter { it.piece != null }; val lane = width - dp(16f) - if (row.face != null) dp(31f) else 0f
        val pad = dp(12f); val top = above(row); val parts = ArrayList<Part>(row.pieces.size + 6); name(row, width)?.let { parts += it }
        // Pictures fill the bubble up to a thin edge, and what is above and below them is as wide.
        val pictured = if (row.pictures.isEmpty()) null else pictures(row.pictures, min(lane * 0.9f, dp(280f)) - dp(2f), top)
        val inner = (if (pictured != null) pictured.wide + dp(2f) else min(lane * 0.9f, dp(600f))) - 2 * pad; var used = if (pictured != null) inner else 0f; var y = top + dp(8f)

        row.quote?.let { quote ->
            val part = quoted(quote, ink, if (row.out) WHITE else Face.color(quote.seed), inner - dp(18f), y - dp(1f))
            parts += part; used = max(used, part.wide); y += part.high + dp(5f)
        }
        if (pictured != null) { if (parts.none { it is Quoted }) y = top + dp(1f); parts += pictured.at(y); y += pictured.high + dp(7f) }
        for (file in row.files) {
            if (file.voice != null) {
                val wide = min(min(dp(132f + 6f * file.voice.seconds), dp(240f)), inner); val high = dp(36f)
                parts += Voiced(file, bars(file.voice.loud, ((wide - dp(42f) - clock(ink, file) - dp(8f) + dp(2f)) / dp(4.5f)).toInt().coerceAtLeast(4)), y, high); used = max(used, wide); y += high + dp(6f); continue
            }
            val room = (inner - dp(50f)).toInt(); val title = middle(file.title, ink.more, room); val under = build(file.under, ink.small, room, 1); val high = max(dp(40f), title.high + under.high + dp(2f))
            parts += Filed(file, title, under, y + dp(1f), high); used = max(used, max(title.wide, under.wide) + dp(50f)); y += high + dp(6f)
        }

        val same = row.pieces.mapIndexed { i, piece -> lent.getOrNull(i)?.takeIf { it.piece == piece } }
        val leads = row.pieces.mapIndexed { i, piece -> piece.lead?.let { (same[i] as? Text)?.lead ?: build(it, ink.body, inner.toInt(), 1, way = if (content.isRtl(piece.text, 0, piece.text.length)) TextDirectionHeuristics.RTL else TextDirectionHeuristics.LTR) } }
        // The widest number of a list makes room for all of them.
        val room = HashMap<Int, Float>()
        for ((i, piece) in row.pieces.withIndex()) leads[i]?.let { room[piece.depth] = maxOf(room[piece.depth] ?: dp(20f), it.wide + dp(6f)) }
        for ((i, piece) in row.pieces.withIndex()) {
            val leadX = min(dp(16f) * piece.depth, inner / 3); val old = same[i]
            when (piece.kind) {
                Piece.Kind.Rule -> { parts += Ruled(piece, leadX, y, dp(9f)); used = max(used, min(inner, dp(200f))); y += dp(13f); continue }
                Piece.Kind.Table -> { val table = (old as? Tabled)?.takeIf { it.x == leadX }?.at(y) as Tabled? ?: table(piece, ink, leadX, inner, y); parts += table; used = max(used, table.x + table.wide); y += table.high + dp(4f); continue }
                Piece.Kind.Image -> { val picture = piece.picture ?: continue; val wide = min(inner - leadX, dp(280f)); val by = min(1f, min(wide / dp(max(1, picture.width).toFloat()), dp(320f) / dp(max(1, picture.height).toFloat()))); val w = max(dp(60f), dp(picture.width.toFloat()) * by); val h = max(dp(40f), dp(picture.height.toFloat()) * by); parts += Pictured(listOf(Tile(picture, 0f, 0f, w, h, null)), pad + leadX, w, y, h, piece); used = max(used, leadX + w); y += h + dp(6f); continue }
                else -> Unit
            }
            val box = when (piece.kind) { Piece.Kind.Code -> Box.Inset; Piece.Kind.Quote -> Box.Bar; else -> Box.None }; val edge = if (box == Box.Inset) dp(8f) else 0f
            val indent = leadX + (if (piece.fold != null) dp(18f) else if (piece.lead != null) room.getValue(piece.depth) else 0f) + (if (piece.kind == Piece.Kind.Quote) dp(10f) else 0f)
            val paint = when (piece.kind) { Piece.Kind.Title -> ink.title; Piece.Kind.Small -> ink.small; Piece.Kind.Code -> ink.code; else -> ink.body }
            val space = (inner - indent - 2 * edge).toInt(); val text = (old as? Text)?.takeIf { it.x == indent + edge }?.text ?: snug(styled(piece.text, piece.marks, ink), paint, space, if (piece.kind == Piece.Kind.Code) TextDirectionHeuristics.LTR else content)
            val wide = text.wide + indent + 2 * edge
            parts += Text(piece, text, leads[i], leadX, indent + edge, y + edge, box, wide); used = max(used, wide); y += text.high + 2 * edge + dp(4f)
        }
        for (card in row.cards) { val part = card(card, ink, min(inner, dp(320f)), y + dp(2f)); parts += part; used = max(used, part.wide); y += part.high + dp(8f) }
        if (row.buttons.isNotEmpty()) { val part = buttons(row.buttons, ink, inner, y + dp(4f)); parts += part; used = inner; y += part.high + dp(10f) }
        val time = time(row, ink); return finish(row, width, inner, used, parts, y, time)
    }

    /** The end of a file's name says what it is, so it is cut in the middle. */
    private fun middle(text: String, paint: TextPaint, width: Int) = build(TextUtils.ellipsize(text.replace('\n', ' '), paint, max(1, width).toFloat(), TextUtils.TruncateAt.MIDDLE), paint, width, 1)
    private fun clock(ink: Ink, file: Attached) = max(ink.number.measureText(file.under), ink.number.measureText("0:00"))

    /** One as large as it is, up to a limit. Several as [album] places them. */
    private fun pictures(all: List<Picture>, most: Float, y: Float): Pictured {
        fun length(picture: Picture) = picture.length?.let { build(it, white, dp(100f).toInt(), 1) }
        if (all.size == 1) {
            val picture = all[0]; val by = min(1f, min(most / dp(max(1, picture.width).toFloat()), dp(400f) / dp(max(1, picture.height).toFloat()))); val wide = (dp(picture.width.toFloat()) * by).coerceIn(min(dp(180f), most), most)
            val high = (wide * picture.height / max(1, picture.width)).coerceIn(dp(60f), dp(400f)); return Pictured(listOf(Tile(picture, 0f, 0f, wide, high, length(picture))), dp(1f), wide, y, high)
        }
        val boxes = album(all.map { it.width.toFloat() / max(1, it.height) }, most, most * 380 / 300, dp(2f), dp(68f))
        return Pictured(all.mapIndexed { i, picture -> boxes[i].let { Tile(picture, it.x, it.y, it.wide, it.high, length(picture)) } }, dp(1f), boxes.maxOf { it.x + it.wide }, y, boxes.maxOf { it.y + it.high })
    }

    private fun card(card: Card, ink: Ink, wide: Float, y: Float): Carded {
        val picture = card.picture
        if (card.large && picture != null) {
            val high = (wide * picture.height / max(1, picture.width)).coerceIn(wide * 0.4f, wide * 0.5625f); val room = (wide - dp(24f)).toInt(); val title = card.title?.let { build(it, ink.more, room, 2) }; val under = card.under?.let { build(it, ink.under, room, 1) }
            return Carded(card, title, under, Tile(picture, 0f, 0f, wide, high, picture.length?.let { build(it, white, dp(100f).toInt(), 1) }), wide, y, high + (if (title == null && under == null) 0f else dp(18f) + (title?.high ?: 0) + (under?.high ?: 0)))
        }
        val side = if (picture != null) dp(42f) else 0f; val room = (wide - dp(26f) - side - if (card.task) dp(18f) else 0f).toInt(); val title = card.title?.let { build(it, ink.name, room, if (card.task) 2 else 1) }; val under = card.under?.let { build(it, ink.under, room, 1) }
        val high = max(dp(if (picture != null) 44f else 30f), (title?.high ?: 0) + (under?.high ?: 0) + dp(12f)); val full = max(title?.wide ?: 0f, under?.wide ?: 0f) + dp(27f) + side + if (card.task) dp(18f) else 0f
        return Carded(card, title, under, picture?.let { Tile(it, min(full, wide) - dp(38f), (high - dp(32f)) / 2, dp(32f), dp(32f), null) }, min(full, wide), y, high)
    }

    /** Those in one line are as wide as each other. */
    private fun buttons(lines: List<List<Press>>, ink: Ink, inner: Float, from: Float): Buttons {
        val all = ArrayList<Button>(); var y = from; val gap = dp(6f)
        for (line in lines) {
            val wide = (inner - gap * (line.size - 1)) / line.size; val room = (wide - dp(16f)).toInt()
            val texts = line.map { build(it.text, when (it.look) { Press.Look.Plain -> ink.button; Press.Look.Main -> ink.main; Press.Look.Danger -> ink.danger }, room, 3, Layout.Alignment.ALIGN_CENTER) to it.under?.let { under -> build(under, ink.under, room, 2, Layout.Alignment.ALIGN_CENTER) } }
            val high = max(dp(38f), texts.maxOf { (text, under) -> text.high + (under?.high ?: 0) } + dp(16f))
            line.forEachIndexed { i, press -> all += Button(press, (wide + gap) * i, y, wide, high, texts[i].first, texts[i].second) }; y += high + gap
        }
        return Buttons(all, from, y - gap - from)
    }

    /** Columns are as wide as what is in them. When that is too much, the widest ones give way. */
    private fun table(piece: Piece, ink: Ink, x: Float, inner: Float, y: Float): Tabled {
        val rows = piece.table; val count = rows.maxOf { it.size }; val gap = dp(12f); val room = inner - x - gap * (count - 1); val wanted = FloatArray(count) { dp(16f) }
        val texts = rows.mapIndexed { i, row -> row.mapIndexed { k, cell -> val text = styled(cell.text, cell.marks, ink); text.also { wanted[k] = max(wanted[k], ceil(Layout.getDesiredWidth(it, if (i == 0) ink.more else ink.cell)) + 1f) } } }
        val wide = FloatArray(count); var left = room; wanted.indices.sortedBy { wanted[it] }.forEachIndexed { done, k -> wide[k] = max(1f, min(wanted[k], left / (count - done))); left -= wide[k] }
        val at = FloatArray(count); for (k in 1 until count) at[k] = at[k - 1] + wide[k - 1] + gap
        val slots = ArrayList<Slot>(); val rules = ArrayList<Float>(); var down = dp(4f)
        rows.forEachIndexed { i, row ->
            if (i > 0) { rules += down + dp(5f); down += dp(10f) }
            val made = row.mapIndexed { k, cell -> Slot(cell, build(texts[i][k], if (i == 0) ink.more else ink.cell, wide[k].toInt(), at = when (cell.side) { 0 -> Layout.Alignment.ALIGN_CENTER; 1 -> Layout.Alignment.ALIGN_OPPOSITE; else -> Layout.Alignment.ALIGN_NORMAL }), at[k], down) }
            slots += made; down += made.maxOfOrNull { it.text.high } ?: 0
        }
        return Tabled(piece, slots, rules, x, at[count - 1] + wide[count - 1], y, down + dp(4f))
    }

    /**
     * What stands under the text: reactions, the thread, and the time. That is on the last line if there is room beside it.
     * [y] is where the next part would go.
     */
    private fun finish(row: Row, width: Int, inner: Float, wide: Float, parts: MutableList<Part>, from: Float, time: Lines, end: End? = null, fixed: Bubble? = null): Measured {
        val ink = ink(row); var used = wide; var y = from; val timeWide = time.withState(row)
        var beside = 0f; var base = 0f; var room = 0f
        if (row.reactions.isNotEmpty()) {
            val chips = chips(row, ink, y + dp(2f), inner, dp(6f) + timeWide, used); parts += chips; used = max(used, chips.all.maxOf { it.x + it.wide }); y += chips.high + dp(6f)
            val last = chips.all.last(); beside = last.x + last.wide; base = last.y + dp(32f) - dp(3f); room = 1f
        }
        row.replies?.let { replies ->
            val space = (inner - dp(22f) - faces(replies.faces.size) - dp(16f)).toInt(); val title = replies.title?.let { build(it, ink.more, space, 1) }; val text = build(replies.text, if (title == null) ink.more else ink.small, space, 1); val high = if (title == null) max(dp(36f), text.high + dp(12f)) else max(dp(52f), title.high + text.high + dp(14f))
            parts += Thread(replies, title, text, y + dp(2f), high); used = max(used, max(dp(190f), max(title?.wide ?: 0f, text.wide) + dp(22f) + faces(replies.faces.size) + dp(16f))).coerceAtMost(inner); y += high + dp(6f); room = 0f
        }
        val last = parts.lastOrNull()
        if (last is Text && last.box == Box.None) {
            val layout = last.text.layout; val line = end?.line ?: (layout.lineCount - 1)
            // What is read the other way ends where the time stands, or doesn't begin at the edge.
            if (last.text.rtl == rtl && layout.getParagraphDirection(line) == (if (rtl) Layout.DIR_RIGHT_TO_LEFT else Layout.DIR_LEFT_TO_RIGHT)) { beside = last.x + layout.getLineWidth(line); base = last.y + layout.getLineBaseline(line); room = 1f }
        }
        val alone = last is Pictured && last.piece == null
        val bottom: Float; val timeY: Float
        if (alone) { timeY = y - dp(7f) - time.high - dp(8f); bottom = y - dp(6f) }
        else if (room > 0 && beside + dp(6f) + timeWide <= inner) {
            used = max(used, beside + dp(6f) + timeWide); timeY = base - time.layout.getLineBaseline(0); bottom = y + dp(4f)
        } else { used = max(used, timeWide); timeY = y - dp(if (last is Text) 1f else 0f); bottom = timeY + time.high + dp(6f) }
        val low = max(bottom, above(row) + dp(36f)); val shift = if (low > bottom && parts.none { it is Pictured && it.piece == null }) (low - bottom) / 2 else 0f
        val placed = if (shift > 0) parts.map { it.at(it.y + if (it is Name) 0f else shift) } else parts
        val whole = used + dp(24f); val left = fixed?.left ?: left(row, whole, width)
        return Measured(row, width, ceil(low).toInt(), Bubble(left, above(row), fixed?.right ?: (left + whole), ceil(low)), placed, time, ceil(low) - timeY - shift, end)
    }
    private fun faces(count: Int) = if (count == 0) 0f else dp(20f + (count - 1) * 12f) + dp(8f)

    private fun chips(row: Row, ink: Ink, top: Float, inner: Float, room: Float, used: Float): Chips {
        val all = ArrayList<Chip>(); var x = 0f; var y = top
        row.reactions.forEach { reaction ->
            val sign = build(reaction.emoji, emoji, dp(60f).toInt(), 1); val count = if (reaction.faces.isEmpty()) build("${reaction.count}", ink.count, dp(60f).toInt(), 1) else null
            val wide = dp(7f) + sign.wide + dp(4f) + (count?.let { it.wide + dp(8f) } ?: (dp(26f + (reaction.faces.size - 1) * 18f) + dp(3f)))
            if (x > 0 && x + wide > inner) { x = 0f; y += dp(36f) }
            all += Chip(reaction, x, y, wide, sign, count); x += wide + dp(4f)
        }
        return Chips(all, top, y + dp(32f) - top)
    }

    private fun Part.at(y: Float, high: Float = this.high): Part = when (this) {
        is Name -> Name(text, x, y); is Text -> Text(piece, text, lead, leadX, x, y, box, boxWidth, high); is Quoted -> Quoted(quote, name, text, y, high); is Pictured -> Pictured(tiles, x, wide, y, high, piece)
        is Filed -> Filed(file, title, under, y, high); is Voiced -> Voiced(file, bars, y, high); is Carded -> Carded(card, title, under, tile, wide, y, high); is Tabled -> Tabled(piece, slots, rules, x, wide, y, high); is Ruled -> Ruled(piece, x, y, high)
        is Buttons -> Buttons(all.map { Button(it.press, it.x, it.y + y - this.y, it.wide, it.high, it.text, it.under) }, y, high)
        is Chips -> Chips(all.map { Chip(it.reaction, it.x, it.y + y - this.y, it.wide, it.emoji, it.count) }, y, high); is Thread -> Thread(replies, title, text, y, high)
    }

    /** The row with as many whole lines as [letters] need. What stands under the text moves up. */
    internal fun upTo(measured: Measured, letters: Int): Measured {
        var from = 0; if (measured.bare || measured.row.pieces.sumOf { it.text.length + 1 } - 1 <= letters) return measured
        val parts = ArrayList<Part>(measured.parts.size)
        for (part in measured.parts) {
            // A table comes as a whole.
            if (part !is Text) { parts += part; part.piece?.let { from += it.text.length + 1 }; continue }
            if (from + part.piece.text.length <= letters) { parts += part; from += part.piece.text.length + 1; continue }
            val layout = part.text.layout; val line = layout.getLineForOffset((letters - from).coerceAtLeast(0)); val high = layout.getLineBottom(line).toFloat(); val edge = if (part.box == Box.Inset) dp(8f) else 0f
            val end = End(parts.size, line, from + layout.getLineStart(line), from + layout.getLineEnd(line)); parts += part.at(part.y, high)
            return finish(measured.row, measured.width, measured.bubble.right - measured.bubble.left - dp(24f), 0f, parts, part.y + high + edge + dp(4f), measured.time!!, end, measured.bubble)
        }
        return measured
    }

    // ---- drawing ----

    /** All about the pictures of a row that are here so far. */
    internal interface Photos { fun of(source: Any, pixels: Int): Bitmap?; val context: Context; val live: Live }

    /**
     * Everything but the bubble's fill, which the list draws under all its rows. [bubble] is the row's own, or another one on
     * the way to it: the text starts at its left and top, the time stands in its corner, and there is only as much text as
     * fits. Of an answer that isn't shown to its end, [letters] are, and the last ones fade in.
     */
    internal fun draw(canvas: Canvas, measured: Measured, bubble: Bubble, letters: Float, photos: Photos) {
        val row = measured.row; if (row.kind != Row.Kind.Message) return between(canvas, measured)
        val ink = ink(row); val large = measured.bare; val left = bubble.left + if (large) 0f else dp(12f)
        // On its way out of the field the text still has the field's color.
        if (bubble.color < 1f) ink.all.forEach { it.color = blend(incoming.text, ink.text, bubble.color) }
        val saved = canvas.save()
        if (bubble != measured.bubble) canvas.clipRect(bubble.left, 0f, bubble.right, bubble.bottom - measured.timeUp.coerceAtMost(dp(8f)))
        for ((i, part) in measured.parts.withIndex()) when (part) {
            is Name -> write(canvas, bubble, part.text, bubble.left + part.x, part.y)
            is Text -> {
                // Its own side is the one it is read from, as in a list in another language than the phone's.
                val turn = part.text.rtl
                when (part.box) {
                    Box.None -> Unit
                    Box.Inset -> turned(bubble, left, part.boxWidth, turn).let { canvas.drawRoundRect(it, part.y - dp(8f), it + part.boxWidth, part.y + part.high + dp(8f), dp(8f), dp(8f), ink.inset) }
                    Box.Bar -> turned(bubble, left + part.x - dp(10f), dp(3f), turn).let { canvas.drawRoundRect(it, part.y, it + dp(3f), part.y + part.high, dp(2f), dp(2f), ink.bar) }
                }
                part.lead?.let { write(canvas, bubble, it, left + part.leadX, part.y, turn) }
                part.piece.fold?.let { fold(canvas, it, turned(bubble, left + part.leadX, dp(12f), turn), part.y + part.text.layout.getLineBottom(0) / 2f, turn, ink) }
                at(canvas, place(part, bubble, row, left), part.y) { if (measured.end?.part == i) part.text.layout.draw(canvas, measured.end, letters) else part.text.layout.draw(canvas) }
            }
            is Quoted -> if (large) quote(canvas, part, incoming, own(part, row, bubble), 0f) else quote(canvas, part, ink, bubble, dp(8f))
            is Pictured -> pictures(canvas, part, bubble, measured, photos)
            is Filed -> file(canvas, part, ink, bubble, left, photos.live)
            is Voiced -> voice(canvas, part, ink, bubble, left, photos.live)
            is Carded -> card(canvas, part, ink, bubble, left, photos)
            is Buttons -> buttons(canvas, part, ink, bubble, left, row, photos.live)
            is Tabled -> {
                for (y in part.rules) canvas.drawRect(turned(bubble, left + part.x, part.wide), part.y + y, turned(bubble, left + part.x, part.wide) + part.wide, part.y + y + max(1f, dp(0.7f)), ink.rule)
                for (slot in part.slots) at(canvas, turned(bubble, left + part.x + slot.x, slot.text.layout.width.toFloat()), part.y + slot.y) { slot.text.layout.draw(canvas) }
            }
            is Ruled -> canvas.drawRect(if (rtl) bubble.left + dp(12f) else left + part.x, part.y + part.high / 2, if (rtl) bubble.right - dp(12f) - part.x else bubble.right - dp(12f), part.y + part.high / 2 + max(1f, dp(0.7f)), ink.rule)
            is Chips -> chips(canvas, part, ink, bubble, from(part, measured, bubble), large, photos)
            is Thread -> thread(canvas, part, ink, bubble, photos)
        }
        canvas.restoreToCount(saved)
        measured.time?.let { time ->
            val over = measured.over; val wide = time.withState(row); val y = bubble.bottom - measured.timeUp; val x = foot(measured, bubble, wide)
            val quiet = measured.quiet; val light = (over || ink.out) && !quiet
            if (over) canvas.drawRoundRect(x - dp(6f), y - dp(3f), x + wide + dp(6f), y + time.high + dp(3f), dp(20f), dp(20f), if (quiet) quietPill else pill)
            // On the dark pill it is white for everybody.
            val paint = time.layout.paint; val was = paint.color; if (over && !quiet) paint.color = WHITE; at(canvas, x - time.start, y) { time.layout.draw(canvas) }; paint.color = was
            if (row.out && row.state != null) state(canvas, row.state, x + time.wide + dp(3f), y + time.layout.getLineBaseline(0) - dp(4f), if (quiet) incoming.sign.apply { color = incoming.soft } else if (over) outgoing.sign.apply { color = WHITE } else ink.sign.apply { color = ink.soft })
            row.acks?.let { acks(canvas, it, x + wide - wide(it), y + time.high / 2f, light, photos) }
        }
        if (bubble.color < 1f) ink.all.forEachIndexed { i, paint -> paint.color = if (i < 3) ink.text else ink.soft }
    }

    /** The time stands on a picture, or without a bubble. */
    private val Measured.over get() = bare || parts.lastOrNull().let { it is Pictured && it.piece == null }
    /** Where the time and what is beside it begin. */
    private fun foot(measured: Measured, bubble: Bubble, wide: Float) = turned(bubble, if (measured.bare) (if (measured.row.out) bubble.right else bubble.left + measured.timeEnd) - dp(6f) - wide else bubble.right - (if (measured.over) dp(14f) else dp(12f)) - wide, wide)

    /** A check mark, and the faces of those who have seen to it, or how many they are. [y] is its middle. */
    private fun acks(canvas: Canvas, acks: Acks, x: Float, y: Float, light: Boolean, photos: Photos) {
        canvas.drawRoundRect(x, y - dp(8f), x + wide(acks), y + dp(8f), dp(8f), dp(8f), if (light) seenOut else seen)
        ring.color = if (light) WHITE else incoming.soft; ring.strokeWidth = dp(1.5f); shape.rewind(); shape.moveTo(x + dp(4.7f), y + dp(0.2f)); shape.lineTo(x + dp(7f), y + dp(2.5f)); shape.lineTo(x + dp(11.4f), y - dp(2.4f)); canvas.drawPath(shape, ring)
        if (acks.faces.isEmpty()) { few.color = if (light) WHITE else incoming.soft; canvas.drawText("${acks.count}", x + dp(14f), y - (few.ascent() + few.descent()) / 2, few) }
        acks.faces.forEachIndexed { i, face -> faces.draw(canvas, face, face.photo?.let { photos.of(it, dp(12f).toInt()) }, x + dp(14f + 9f * i), y - dp(6f), dp(12f)) }
    }

    private fun between(canvas: Canvas, measured: Measured) {
        val text = measured.time ?: return; val high = measured.height.toFloat(); val y = (high - text.high) / 2
        if (measured.row.kind == Row.Kind.Unread) canvas.drawRect(0f, dp(6f), measured.width.toFloat(), high - dp(2f), bandFill)
        if (measured.row.kind == Row.Kind.Note) canvas.drawRoundRect(measured.bubble.left - dp(10f), y - dp(5f), measured.bubble.right + dp(10f), y + text.high + dp(5f), dp(11f), dp(11f), note)
        at(canvas, dp(24f), if (measured.row.kind == Row.Kind.Unread) y + dp(2f) else y) { text.layout.draw(canvas) }
    }

    /** Where the layout of a text goes, whose words can begin somewhere in it. */
    private fun place(part: Text, bubble: Bubble, row: Row, left: Float): Float {
        val x = if (row.large && row.out) bubble.right - part.boxWidth else left + part.x
        return turned(bubble, x, part.text.wide, part.text.rtl) - part.text.start
    }
    private fun from(part: Chips, measured: Measured, bubble: Bubble) = if (!measured.bare) bubble.left + dp(12f) else if (measured.row.out) bubble.right - part.all.maxOf { it.x + it.wide } else bubble.left
    private fun write(canvas: Canvas, bubble: Bubble, text: Lines, x: Float, y: Float, turn: Boolean = rtl) = at(canvas, turned(bubble, x, text.wide, turn) - text.start, y) { text.layout.draw(canvas) }

    /** The clock, the check mark, or the exclamation mark. [y] is its middle. */
    private fun state(canvas: Canvas, state: Row.State, x: Float, y: Float, sign: Paint) = when (state) {
        Row.State.Sent -> { canvas.drawLine(x + dp(1.5f), y + dp(0.6f), x + dp(4f), y + dp(3f), sign); canvas.drawLine(x + dp(4f), y + dp(3f), x + dp(9.5f), y - dp(3.2f), sign) }
        Row.State.Sending -> { canvas.drawCircle(x + dp(5.5f), y, dp(4.2f), sign); canvas.drawLine(x + dp(5.5f), y - dp(2.2f), x + dp(5.5f), y, sign); canvas.drawLine(x + dp(5.5f), y, x + dp(7.2f), y + dp(0.8f), sign) }
        Row.State.Failed -> { canvas.drawCircle(x + dp(5.5f), y, dp(4.6f), sign); canvas.drawLine(x + dp(5.5f), y - dp(2.2f), x + dp(5.5f), y + dp(0.4f), sign); canvas.drawPoint(x + dp(5.5f), y + dp(2.4f), sign) }
    }

    private val Quoted.wide get() = max(name.wide, text.wide) + dp(18f)
    /** Without a bubble, what is answered is as wide as its words, on the message's side. */
    private fun own(part: Quoted, row: Row, bubble: Bubble): Bubble {
        val wide = part.wide; val x = turned(bubble, if (row.out) bubble.right - wide else bubble.left, wide)
        return bubble.copy(left = x, right = x + wide)
    }

    /** [edge]: how far it stays from the sides of the bubble. */
    private fun quote(canvas: Canvas, part: Quoted, ink: Ink, bubble: Bubble, edge: Float) {
        val (name, bar) = quoteInk(if (ink.out) WHITE else Face.color(part.quote.seed)); val from = bubble.left + edge; val to = bubble.right - edge; val was = bar.alpha
        bar.alpha = if (ink.out) 0x21 else if (colors.dark) 0x26 else 0x17; canvas.drawRoundRect(from, part.y, to, part.y + part.high, dp(8f), dp(8f), bar); bar.alpha = was
        val line = turned(bubble, from, dp(3.5f)); val round = turned(bubble, from, dp(16f))
        val saved = canvas.save(); canvas.clipRect(line, part.y, line + dp(3.5f), part.y + part.high); canvas.drawRoundRect(round, part.y, round + dp(16f), part.y + part.high, dp(8f), dp(8f), bar); canvas.restoreToCount(saved)
        write(canvas, bubble, part.name, from + dp(9f), part.y + dp(3f)); write(canvas, bubble, part.text, from + dp(9f), part.y + dp(3f) + part.name.high)
    }

    private val fit = Matrix(); private val photo = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private fun pictures(canvas: Canvas, part: Pictured, bubble: Bubble, measured: Measured, photos: Photos) {
        val inText = part.piece != null; val first = inText || measured.parts.first { it !is Name } === part; val last = inText || measured.parts.last() === part; val round = dp(if (inText) 8f else 17f)
        // Without a bubble it stands at the side of whoever sent it.
        val from = if (measured.bare && measured.row.out) bubble.right - part.wide else bubble.left + part.x
        for (tile in part.tiles) {
            val start = tile.x < 1f; val end = tile.x + tile.wide > part.wide - 1f; val top = first && tile.y < 1f; val low = last && tile.y + tile.high > part.high - 1f
            tile(canvas, tile, turned(bubble, from + tile.x, tile.wide), part.y + tile.y, round, if (rtl) end else start, if (rtl) start else end, top, low, bubble, photos)
        }
    }

    /** [left], [right], [top], [low]: where it is at the edge of all of them. A corner is round where two of these meet. */
    private fun tile(canvas: Canvas, tile: Tile, x: Float, y: Float, round: Float, left: Boolean, right: Boolean, top: Boolean, low: Boolean, bubble: Bubble, photos: Photos) {
        val picture = tile.picture; val r = x + tile.wide; val b = y + tile.high; val bitmap = photos.of(picture.source, tile.pixels)
        if (bitmap != null) {
            val by = max(tile.wide / bitmap.width, tile.high / bitmap.height); fit.setScale(by, by); fit.postTranslate(x + (tile.wide - bitmap.width * by) / 2, y + (tile.high - bitmap.height * by) / 2)
            photo.shader = BitmapShader(bitmap, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).also { it.setLocalMatrix(fit) }
        }
        if (picture.sticker) { if (bitmap != null) canvas.drawRect(x, y, r, b, photo); return }
        val paint = if (bitmap == null) note else photo
        if ((left || right) && (top || low)) {
            if (bitmap == null || left && right && top && low) canvas.drawRoundRect(x, y, r, b, round, round, paint)
            else {
                canvas.drawRoundRect(x, y, r, b, round, round, paint); val wide = min(round, tile.wide / 2); val high = min(round, tile.high / 2)
                if (!(left && top)) canvas.drawRect(x, y, x + wide, y + high, paint); if (!(right && top)) canvas.drawRect(r - wide, y, r, y + high, paint)
                if (!(left && low)) canvas.drawRect(x, b - high, x + wide, b, paint); if (!(right && low)) canvas.drawRect(r - wide, b - high, r, b, paint)
            }
        } else canvas.drawRect(x, y, r, b, paint)
        val part = photos.live.parts[picture.key]; val size = min(dp(24f), min(tile.wide, tile.high) / 3.2f)
        if (part != null || picture.video) canvas.drawCircle((x + r) / 2, (y + b) / 2, size, pill)
        if (part != null) going(canvas, (x + r) / 2, (y + b) / 2, size, part, WHITE) else if (picture.video) play(canvas, (x + r) / 2, (y + b) / 2, size * 0.42f, dotOut)
        tile.length?.takeIf { tile.wide > it.wide + dp(20f) }?.let { length ->
            val wide = length.wide + dp(12f); val at = if (rtl) r - dp(8f) - wide else x + dp(8f); canvas.drawRoundRect(at, y + dp(8f), at + wide, y + dp(14f) + length.high, dp(10f), dp(10f), pill)
            at(canvas, at + dp(6f) - length.start, y + dp(11f)) { length.layout.draw(canvas) }
        }
    }

    // One each for everything that is drawn: a row is drawn on one thread only.
    private val shape = Path(); private val ring = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND }
    private fun play(canvas: Canvas, x: Float, y: Float, size: Float, paint: Paint) { shape.rewind(); shape.moveTo(x - size * 0.6f, y - size * 0.95f); shape.lineTo(x + size, y); shape.lineTo(x - size * 0.6f, y + size * 0.95f); shape.close(); canvas.drawPath(shape, paint) }
    private fun pause(canvas: Canvas, x: Float, y: Float, size: Float, paint: Paint) { canvas.drawRoundRect(x - size * 0.75f, y - size * 0.85f, x - size * 0.2f, y + size * 0.85f, size * 0.2f, size * 0.2f, paint); canvas.drawRoundRect(x + size * 0.2f, y - size * 0.85f, x + size * 0.75f, y + size * 0.85f, size * 0.2f, size * 0.2f, paint) }
    /** How much of it is there, around a cross that stops it. */
    private fun going(canvas: Canvas, x: Float, y: Float, size: Float, part: Float, color: Int) {
        ring.color = color; ring.strokeWidth = max(dp(1.6f), size * 0.1f); val at = size * 0.8f; canvas.drawArc(x - at, y - at, x + at, y + at, -90f, 360f * part.coerceIn(0.03f, 1f), false, ring)
        val c = size * 0.26f; canvas.drawLine(x - c, y - c, x + c, y + c, ring); canvas.drawLine(x - c, y + c, x + c, y - c, ring)
    }
    private fun fold(canvas: Canvas, fold: Fold, x: Float, y: Float, turn: Boolean, ink: Ink) {
        ring.color = ink.soft; ring.strokeWidth = dp(1.5f); val m = x + dp(6f); val u = dp(1f)
        if (fold.open) { canvas.drawLine(m - 4 * u, y - 2 * u, m, y + 2 * u, ring); canvas.drawLine(m, y + 2 * u, m + 4 * u, y - 2 * u, ring) }
        else { val way = if (turn) -u else u; canvas.drawLine(m - 2 * way, y - 4 * u, m + 2 * way, y, ring); canvas.drawLine(m + 2 * way, y, m - 2 * way, y + 4 * u, ring) }
    }

    private fun file(canvas: Canvas, part: Filed, ink: Ink, bubble: Bubble, left: Float, live: Live) {
        val x = turned(bubble, left, dp(40f)) + dp(20f); val y = part.y + dp(20f); canvas.drawCircle(x, y, dp(20f), if (ink.out) ink.chip else dot); val sign = ring.apply { color = WHITE; strokeWidth = dp(1.8f) }; val going = live.parts[part.file.key]
        if (going != null) going(canvas, x, y, dp(20f), going, WHITE)
        else if (part.file.key in live.here) { // A sheet with a folded corner.
            shape.rewind(); shape.moveTo(x + dp(2f), y - dp(9f)); shape.lineTo(x - dp(6f), y - dp(9f)); shape.lineTo(x - dp(6f), y + dp(9f)); shape.lineTo(x + dp(6.5f), y + dp(9f)); shape.lineTo(x + dp(6.5f), y - dp(4.5f)); shape.close(); shape.moveTo(x + dp(2f), y - dp(9f)); shape.lineTo(x + dp(2f), y - dp(4.5f)); shape.lineTo(x + dp(6.5f), y - dp(4.5f)); canvas.drawPath(shape, sign)
        } else { canvas.drawLine(x, y - dp(7f), x, y + dp(5f), sign); canvas.drawLine(x - dp(5f), y + dp(0.5f), x, y + dp(5.5f), sign); canvas.drawLine(x + dp(5f), y + dp(0.5f), x, y + dp(5.5f), sign); canvas.drawLine(x - dp(6f), y + dp(9f), x + dp(6f), y + dp(9f), sign) }
        val top = part.y + (part.high - part.title.high - part.under.high) / 2; write(canvas, bubble, part.title, left + dp(50f), top)
        if (going == null) write(canvas, bubble, part.under, left + dp(50f), top + part.title.high)
        else say(canvas, "${(going * 100).toInt()}%", ink.number, bubble, left + dp(50f), top + part.title.high + part.under.layout.getLineBaseline(0))
    }
    /** A few digits that change all the time. */
    private fun say(canvas: Canvas, text: String, paint: TextPaint, bubble: Bubble, x: Float, base: Float) = canvas.drawText(text, turned(bubble, x, paint.measureText(text)), base, paint)

    private fun voice(canvas: Canvas, part: Voiced, ink: Ink, bubble: Bubble, left: Float, live: Live) {
        val x = turned(bubble, left, dp(34f)) + dp(17f); val y = part.y + part.high / 2; val going = live.parts[part.file.key]; val now = live.playing?.takeIf { it.key == part.file.key }
        canvas.drawCircle(x, y, dp(17f), if (ink.out) dotOut else dot); val sign = if (ink.out) fill(ink.mineCount) else dotOut
        if (going != null) going(canvas, x, y, dp(17f), going, if (ink.out) ink.mineCount else WHITE) else if (now?.on == true) pause(canvas, x, y, dp(8f), sign) else play(canvas, x, y, dp(8f), sign)
        val over = (now?.at ?: 1f) * part.bars.size
        part.bars.forEachIndexed { i, bar -> val high = max(dp(2.5f), dp(22f) * bar); val at = turned(bubble, left + dp(42f) + dp(4.5f) * i, dp(2.5f)); canvas.drawRoundRect(at, y - high / 2, at + dp(2.5f), y + high / 2, dp(1.25f), dp(1.25f), if (i < over) ink.sound else ink.silence) }
        say(canvas, now?.time ?: if (going != null) "${(going * 100).toInt()}%" else part.file.under, ink.number, bubble, left + dp(42f) + dp(4.5f) * part.bars.size - dp(2f) + dp(8f), y - (ink.number.ascent() + ink.number.descent()) / 2)
    }

    private fun card(canvas: Canvas, part: Carded, ink: Ink, bubble: Bubble, left: Float, photos: Photos) {
        val x = turned(bubble, left, part.wide); val round = dp(if (part.card.large && part.tile != null) 14f else 8f); canvas.drawRoundRect(x, part.y, x + part.wide, part.y + part.high, round, round, ink.inset)
        val texts = (part.title?.high ?: 0) + (part.under?.high ?: 0)
        if (part.card.large && part.tile != null) {
            tile(canvas, part.tile, x, part.y, round, left = true, right = true, top = true, low = texts == 0, bubble, photos); var y = part.y + part.tile.high + dp(9f)
            part.title?.let { write(canvas, bubble, it, left + dp(12f), y); y += it.high }; part.under?.let { write(canvas, bubble, it, left + dp(12f), y) }; return
        }
        val edge = turned(bubble, left, dp(4f)); val saved = canvas.save(); canvas.clipRect(edge, part.y, edge + dp(4f), part.y + part.high); val at = turned(bubble, left, dp(16f)); canvas.drawRoundRect(at, part.y, at + dp(16f), part.y + part.high, round, round, if (ink.out) dotOut else dot); canvas.restoreToCount(saved)
        var from = left + dp(14f); if (part.card.task) { val c = turned(bubble, from, dp(12f)); ring.color = ink.soft; ring.strokeWidth = dp(1.3f); val y = part.y + part.high / 2; canvas.drawRoundRect(c, y - dp(6f), c + dp(12f), y + dp(6f), dp(3.5f), dp(3.5f), ring); from += dp(18f) }
        var y = part.y + (part.high - texts) / 2; part.title?.let { write(canvas, bubble, it, from, y); y += it.high }; part.under?.let { write(canvas, bubble, it, from, y) }
        part.tile?.let { tile(canvas, it, turned(bubble, left + it.x, it.wide), part.y + it.y, dp(6f), left = true, right = true, top = true, low = true, bubble, photos) }
    }

    private fun buttons(canvas: Canvas, part: Buttons, ink: Ink, bubble: Bubble, left: Float, row: Row, live: Live) {
        for (button in part.all) {
            val x = turned(bubble, left + button.x, button.wide); val look = button.press.look; val waits = (row.key to button.press.id) in live.pressed
            canvas.drawRoundRect(x, button.y, x + button.wide, button.y + button.high, dp(11f), dp(11f), when (look) { Press.Look.Main -> ink.mine; Press.Look.Danger -> ink.risk; Press.Look.Plain -> ink.chip })
            if (waits) {
                // Three dots until there is an answer. They stand still: the row isn't drawn again for them.
                val paint = fill(when (look) { Press.Look.Main -> ink.mineCount; Press.Look.Danger -> ink.danger.color; Press.Look.Plain -> ink.button.color }); for (i in -1..1) canvas.drawCircle(x + button.wide / 2 + dp(9f) * i, button.y + button.high / 2, dp(2.5f), paint); continue
            }
            val y = button.y + (button.high - button.text.high - (button.under?.high ?: 0)) / 2; at(canvas, x + (button.wide - button.text.layout.width) / 2, y) { button.text.layout.draw(canvas) }; button.under?.let { under -> at(canvas, x + (button.wide - under.layout.width) / 2, y + button.text.high) { under.layout.draw(canvas) } }
        }
    }

    private fun chips(canvas: Canvas, part: Chips, ink: Ink, bubble: Bubble, left: Float, bare: Boolean, photos: Photos) {
        val ink = if (bare) incoming else ink
        for (chip in part.all) {
            val x = left + chip.x; val from = turned(bubble, x, chip.wide); val mine = chip.reaction.mine
            canvas.drawRoundRect(from, chip.y, from + chip.wide, chip.y + dp(32f), dp(16f), dp(16f), if (mine) ink.mine else ink.chip)
            write(canvas, bubble, chip.emoji, x + dp(7f), chip.y + (dp(32f) - chip.emoji.high) / 2)
            var next = x + dp(11f) + chip.emoji.wide
            chip.count?.let { count -> val paint = count.layout.paint; val was = paint.color; if (mine) paint.color = ink.mineCount; write(canvas, bubble, count, next, chip.y + (dp(32f) - count.high) / 2); paint.color = was }
            for (face in chip.reaction.faces) { faces.draw(canvas, face, face.photo?.let { photos.of(it, dp(26f).toInt()) }, turned(bubble, next, dp(26f)), chip.y + dp(3f), dp(26f)); next += dp(18f) }
        }
    }

    private fun thread(canvas: Canvas, part: Thread, ink: Ink, bubble: Bubble, photos: Photos) {
        canvas.drawRoundRect(bubble.left + dp(8f), part.y, bubble.right - dp(8f), part.y + part.high, dp(10f), dp(10f), ink.inset); var x = bubble.left + dp(17f); val middle = part.y + part.high / 2
        for (face in part.replies.faces) { faces.draw(canvas, face, face.photo?.let { photos.of(it, dp(20f).toInt()) }, turned(bubble, x, dp(20f)), middle - dp(10f), dp(20f)); x += dp(12f) }
        if (part.replies.faces.isNotEmpty()) x += dp(16f)
        val high = part.title?.high ?: 0; val top = middle - (high + part.text.high) / 2f; part.title?.let { write(canvas, bubble, it, x, top) }; write(canvas, bubble, part.text, x, top + high)
        if (part.replies.new) canvas.drawCircle(turned(bubble, bubble.right - dp(20f), dp(8f)) + dp(4f), middle, dp(4f), if (ink.out) dotOut else dot)
    }

    private fun StaticLayout.draw(canvas: Canvas, end: End, letters: Float) {
        val top = getLineTop(end.line).toFloat(); val bottom = getLineBottom(end.line).toFloat(); val wide = width.toFloat()
        var saved = canvas.save(); canvas.clipRect(0f, 0f, wide, top); draw(canvas); canvas.restoreToCount(saved)
        // As far across the line as letters of it are shown, from the side it is read from.
        val ltr = getParagraphDirection(end.line) == Layout.DIR_LEFT_TO_RIGHT; val across = getLineWidth(end.line) * ((letters - end.from) / (end.to - end.from)).coerceIn(0f, 1f)
        val edge = if (ltr) getLineLeft(end.line) + across else getLineRight(end.line) - across; val soft = if (ltr) edge - dp(24f) else edge + dp(24f)
        // Only this line: a layout draws all of its lines that aren't cut off.
        saved = canvas.saveLayer(0f, top, wide, bottom, null); canvas.clipRect(0f, top, wide, bottom); draw(canvas)
        fade.shader = LinearGradient(soft, 0f, edge, 0f, 0, 0xFF000000.toInt(), Shader.TileMode.CLAMP); canvas.drawRect(0f, top, wide, bottom, fade)
        canvas.restoreToCount(saved)
    }
    private val fade = Paint().apply { blendMode = BlendMode.DST_OUT }

    // ---- touching ----

    internal fun touches(measured: Measured, x: Float, y: Float) = measured.row.kind == Row.Kind.Message && turned(measured.bubble, x, 0f).let { it >= measured.bubble.left - dp(4f) && it <= measured.bubble.right + dp(8f) } && y >= measured.bubble.top - dp(2f)

    /** What is at a point of the row. */
    internal fun spot(measured: Measured, x: Float, y: Float): Spot? {
        val bubble = measured.bubble; if (measured.row.kind != Row.Kind.Message) return null
        if (measured.row.face != null && (if (rtl) measured.width - x else x) < dp(40f)) return Spot.Face
        measured.row.acks?.let { acks -> measured.time?.let { time ->
            val wide = time.withState(measured.row); val end = foot(measured, bubble, wide) + wide; val middle = bubble.bottom - measured.timeUp + time.high / 2f
            // A finger gets more room than there is to see.
            if (x >= end - wide(acks) - dp(8f) && x <= end + dp(10f) && y >= middle - dp(13f) && (!measured.bare || y <= middle + dp(13f))) return Spot.Ack
        } }
        val left = bubble.left + if (measured.bare) 0f else dp(12f)
        for (part in measured.parts) {
            if (y < part.y - dp(4f) || y >= part.y + part.high + dp(4f) || x < bubble.left || x > bubble.right) continue
            when (part) {
                is Quoted -> { if (measured.bare) own(part, measured.row, bubble).let { if (x < it.left || x > it.right) return null }; return Spot.Quote(part.quote.id) }
                is Pictured -> { val from = bubble.left + part.x; part.tiles.find { tile -> !tile.picture.sticker && turned(bubble, from + tile.x, tile.wide).let { x >= it && x <= it + tile.wide } && y >= part.y + tile.y && y <= part.y + tile.y + tile.high }?.let { return Spot.Picture(it.picture) } }
                is Filed -> return Spot.File(part.file)
                is Voiced -> return Spot.File(part.file)
                is Carded -> if (turned(bubble, left, part.wide).let { x >= it && x <= it + part.wide }) part.card.link?.let { return Spot.Link(it) }
                is Buttons -> part.all.find { button -> turned(bubble, left + button.x, button.wide).let { x >= it && x <= it + button.wide } && y >= button.y - dp(3f) && y <= button.y + button.high + dp(3f) }?.let { return Spot.Press(it.press) }
                is Tabled -> part.slots.find { slot -> turned(bubble, left + part.x + slot.x, slot.text.layout.width.toFloat()).let { x >= it && x <= it + slot.text.layout.width } && y >= part.y + slot.y && y <= part.y + slot.y + slot.text.high }?.let { slot -> link(slot.text.layout, slot.cell.marks, x - turned(bubble, left + part.x + slot.x, slot.text.layout.width.toFloat()), y - part.y - slot.y)?.let { return Spot.Link(it) } }
                is Ruled -> Unit
                is Thread -> return Spot.Replies(part.replies.chat)
                is Chips -> { val from = from(part, measured, bubble); val across = turned(bubble, x, 0f); part.all.find { across >= from + it.x && across <= from + it.x + it.wide && y >= it.y && y <= it.y + dp(32f) }?.let { return Spot.Reaction(it.reaction.emoji) } }
                is Text -> {
                    part.piece.fold?.let { return Spot.Fold(it) }
                    val down = y - part.y; if (down < 0 || down >= part.high) continue
                    link(part.text.layout, part.piece.marks, x - place(part, bubble, measured.row, left), down)?.let { return Spot.Link(it) }
                }
                is Name -> Unit
            }
        }
        return null
    }

    private fun link(layout: StaticLayout, marks: List<Mark>, across: Float, down: Float): String? {
        if (marks.none { it.link != null }) return null
        val line = layout.getLineForVertical(down.toInt()); if (across < layout.getLineLeft(line) || across > layout.getLineRight(line)) return null
        val at = layout.getOffsetForHorizontal(line, across); return marks.find { it.link != null && at >= it.start && at <= it.end }?.link
    }

    /** The voice message whose bars are at a point of the row, and how far into it that is. */
    internal fun into(measured: Measured, x: Float, y: Float): Pair<Attached, Float>? {
        val part = measured.parts.find { it is Voiced && y >= it.y && y <= it.y + it.high } as Voiced? ?: return null; val bubble = measured.bubble; val across = turned(bubble, x, 0f) - bubble.left - dp(54f); val wide = dp(4.5f) * part.bars.size
        return if (across < -dp(6f) || across > wide + dp(6f)) null else part.file to (across / wide).coerceIn(0f, 1f)
    }
    /** How far into a voice message a finger is that began on its bars, wherever it went since. */
    internal fun along(measured: Measured, file: Attached, x: Float): Float? { val part = measured.parts.find { it is Voiced && it.file.key == file.key } as Voiced? ?: return null; return ((turned(measured.bubble, x, 0f) - measured.bubble.left - dp(54f)) / (dp(4.5f) * part.bars.size)).coerceIn(0f, 1f) }

    private inline fun at(canvas: Canvas, x: Float, y: Float, draw: () -> Unit) { val saved = canvas.save(); canvas.translate(x.roundToInt().toFloat(), y.roundToInt().toFloat()); draw(); canvas.restoreToCount(saved) }

    private companion object { const val WHITE = -1 }
}
