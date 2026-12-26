package chat.inline.timeline

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row as Across
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.layout.LazyLayoutCacheWindow
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.LocalBackgroundTextMeasurementExecutor
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.concurrent.Executors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.withContext

private val textThread by lazy { Executors.newSingleThreadExecutor() }

/** A row with its styled text ready, so that no row builds strings while it scrolls in. */
private class Prepared(val row: Row, val texts: List<AnnotatedString>)

private class Styles(look: Look) {
    private fun style(size: Float, color: Int, weight: FontWeight? = null, family: FontFamily? = null) = TextStyle(Color(color), size.sp, weight, fontFamily = family, textDirection = TextDirection.Content)
    val body = style(look.body, look.text); val title = style(look.title, look.text, FontWeight.Bold); val code = style(look.code, look.text, family = FontFamily.Monospace)
    val small = style(look.small, look.quiet); val failed = style(look.small, look.failed); val name = style(look.code, look.name, FontWeight.Bold)
    private val marks = mapOf(
        Mark.Kind.Bold to SpanStyle(fontWeight = FontWeight.Bold), Mark.Kind.Italic to SpanStyle(fontStyle = FontStyle.Italic),
        Mark.Kind.Underline to SpanStyle(textDecoration = TextDecoration.Underline), Mark.Kind.Strike to SpanStyle(textDecoration = TextDecoration.LineThrough),
        Mark.Kind.Code to SpanStyle(fontFamily = FontFamily.Monospace, background = Color(look.inset)), Mark.Kind.Link to SpanStyle(color = Color(look.link)),
    )
    fun prepare(row: Row) = Prepared(row, row.pieces.map { piece ->
        buildAnnotatedString {
            append(piece.text)
            for (mark in piece.marks) if (mark.link != null) addLink(LinkAnnotation.Url(mark.link, TextLinkStyles(marks.getValue(mark.kind))), mark.start, mark.end) else addStyle(marks.getValue(mark.kind), mark.start, mark.end)
        }
    })
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun ComposeList(rows: List<Row>, look: Look, padding: PaddingValues, onOlder: () -> Unit, onFailed: (Row) -> Unit, modifier: Modifier) {
    val styles = remember(look) { Styles(look) }
    // Google's two settings for lists like this: rows of a screen's height kept ready on both sides, and a second thread that measures text ahead.
    val state = rememberLazyListState(); val ready = remember { LazyLayoutCacheWindow(aheadFraction = 1f, behindFraction = 1f) }
    val input by rememberUpdatedState(rows); var shown by remember { mutableStateOf(emptyList<Prepared>()) }
    LaunchedEffect(styles) {
        snapshotFlow { input }.conflate().collect { rows ->
            val before = shown.associateBy { it.row.key }
            val new = withContext(Dispatchers.Default) { rows.map { row -> before[row.key]?.takeIf { it.row == row } ?: styles.prepare(row) } }
            state.follow(shown.firstOrNull()?.row, rows); shown = new
        }
    }
    Older(state, onOlder)
    CompositionLocalProvider(LocalBackgroundTextMeasurementExecutor provides textThread) {
        LazyColumn(modifier, state, contentPadding = padding, reverseLayout = true, cacheWindow = ready) {
            items(shown, key = { it.row.key }, contentType = { it.row.pieces.size.coerceAtMost(2) }) { MessageRow(it, look, styles, onFailed) }
        }
    }
}

private val bubble = RoundedCornerShape(16.dp)
private val inset = RoundedCornerShape(8.dp)

@Composable
private fun MessageRow(item: Prepared, look: Look, styles: Styles, onFailed: (Row) -> Unit) {
    val row = item.row
    Box(Modifier.fillMaxWidth().padding(start = if (row.out) 68.dp else 12.dp, end = if (row.out) 12.dp else 68.dp, top = 2.dp, bottom = 2.dp).semantics(mergeDescendants = true) {}.failed(row, onFailed)) {
        Column(
            Modifier.align(if (row.out) Alignment.CenterEnd else Alignment.CenterStart).background(Color(if (row.out) look.outgoing else look.incoming), bubble).padding(horizontal = 12.dp, vertical = 6.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            row.sender?.let { BasicText(it, style = styles.name, maxLines = 1) }
            row.pieces.forEachIndexed { i, piece -> key(i) { PieceText(piece, item.texts[i], look, styles) } }
            if (row.reactions.isNotEmpty()) BasicText(row.reactions.joinToString("   "), Modifier.background(Color(look.inset), inset).padding(8.dp), style = styles.small)
            BasicText(row.note, Modifier.align(Alignment.End), style = if (row.failed) styles.failed else styles.small)
        }
    }
}

@Composable
private fun PieceText(piece: Piece, text: AnnotatedString, look: Look, styles: Styles) {
    val at = Modifier.padding(start = (16 * piece.depth).dp)
    when {
        piece.kind == Piece.Kind.Code -> BasicText(text, at.background(Color(look.inset), inset).padding(8.dp), style = styles.code)
        piece.kind == Piece.Kind.Quote -> BasicText(text, at.drawBehind { drawRoundRect(Color(look.quiet), size = Size(3.dp.toPx(), size.height), cornerRadius = CornerRadius(1.5.dp.toPx())) }.padding(start = 10.dp), style = styles.body)
        piece.lead != null -> Across(at) { BasicText(piece.lead, Modifier.widthIn(min = 20.dp).padding(end = 6.dp), style = styles.body, softWrap = false); BasicText(text, style = styles.body) }
        else -> BasicText(text, at, style = when (piece.kind) { Piece.Kind.Title -> styles.title; Piece.Kind.Small -> styles.small; else -> styles.body })
    }
}
