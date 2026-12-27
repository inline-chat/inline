package chat.inline.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import chat.inline.core.Found
import chat.inline.protocol.User
import chat.inline.ui.Avatar
import chat.inline.ui.Empty
import chat.inline.ui.Face
import chat.inline.ui.FaceRow
import chat.inline.ui.HideKeyboard
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.SectionTitle
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.Type
import chat.inline.ui.tap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row

/** What the server found for some words. */
private class Results(val people: List<User>, val messages: List<Found>, val names: Map<Long, User>, val failed: Boolean = false)

/** Chats that are on the phone at once, and people and messages from the server a moment later. */
@Composable
fun SearchResults(query: String, inline: Core.State.SignedIn, lines: List<ChatLine>, list: LazyListState, padding: PaddingValues, onOpen: (Long, Long?) -> Unit) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); val account = inline.account; val asked = query.trim()
    var results by remember { mutableStateOf<Results?>(null) }; var busy by remember { mutableStateOf(false) }; var more by remember(asked) { mutableStateOf(false) }
    LaunchedEffect(asked) {
        list.scrollToItem(0)
        if (asked.isEmpty()) { results = null; busy = false; return@LaunchedEffect }
        busy = true; delay(220)
        results = try {
            coroutineScope { val people = async { account.people(asked) }; val messages = async { account.messages(asked) }; val found = messages.await(); Results(people.await(), found, account.users(found.mapTo(HashSet()) { it.from })) }
        } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { Results(emptyList(), emptyList(), emptyMap(), failed = true) }
        busy = false
    }
    val chats = remember(asked, lines) { if (asked.isEmpty()) emptyList() else find(asked, lines) }; val titles = remember(lines) { lines.associateBy { it.id } }; val now = results
    if (asked.isEmpty()) return Empty(Icons.Search, words[R.string.search_empty], Modifier.fillMaxSize().imePadding(), words[R.string.search_empty_under])
    if (chats.isEmpty() && !busy && now != null && now.people.isEmpty() && now.messages.isEmpty()) return Empty(Icons.Search, words[if (now.failed) R.string.no_connection else R.string.nothing_found], Modifier.fillMaxSize().imePadding())
    HideKeyboard(list)
    LazyColumn(Modifier.fillMaxSize().imePadding(), list, contentPadding = padding) {
        part(chats, words[R.string.chats]) {
            items(if (more) chats else chats.take(FEW), key = { "chat ${it.id}" }) { line -> FaceRow(line.face, line.title, under = line.text, size = 38.dp, side = 24.dp, onTap = { onOpen(line.id, null) }) }
            if (!more && chats.size > FEW) item(key = "more") { TextButton(words[R.string.show_more], Modifier.padding(start = 10.dp)) { more = true } }
        }
        part(now?.people.orEmpty(), words[R.string.people]) {
            items(now!!.people, key = { "person ${it.id}" }) { user -> FaceRow(user.face(), words.name(user), under = user.username?.ifBlank { null }?.let { "@$it" }, size = 38.dp, side = 24.dp, onTap = { scope.launch { inline.attempt { onOpen(direct(user.id), null) } } }) }
        }
        part(now?.messages.orEmpty(), words[R.string.messages]) {
            items(now!!.messages, key = { "message ${it.chat} ${it.message}" }) { found -> val line = titles[found.chat]; FoundRow(found, line?.face ?: Unknown, line?.title ?: words[R.string.untitled], now.names[found.from], words) { onOpen(found.chat, found.message) } }
        }
        if (busy) item(key = "busy") { Box(Modifier.fillMaxWidth().padding(24.dp), Alignment.Center) { Spinner(color = Inline.colors.quiet) } }
    }
}

private fun LazyListScope.part(all: List<*>, title: String, rows: LazyListScope.() -> Unit) { if (all.isNotEmpty()) { item(key = title) { SectionTitle(title) }; rows() } }

@Composable
private fun FoundRow(found: Found, face: Face, title: String, from: User?, words: Words, onTap: () -> Unit) {
    val colors = Inline.colors
    val text = remember(found, colors) {
        // The words that were found are what matters, and they can be far into a long message.
        val start = found.marks.firstOrNull()?.first?.let { if (it > 40) found.text.lastIndexOf(' ', it - 24).coerceAtLeast(0) else 0 } ?: 0
        val shown = (if (start > 0) "…" else "") + found.text.substring(start.coerceAtMost(found.text.length)).replace('\n', ' '); val by = (if (start > 0) 1 else 0) - start
        AnnotatedString(shown, found.marks.mapNotNull { mark -> val a = (mark.first + by).coerceIn(0, shown.length); val b = (mark.last + 1 + by).coerceIn(0, shown.length); if (a < b) AnnotatedString.Range(SpanStyle(colors.text, fontWeight = FontWeight.SemiBold), a, b) else null })
    }
    Row(Modifier.fillMaxWidth().tap(onTap = onTap).padding(horizontal = 24.dp, vertical = 9.dp), Arrangement.spacedBy(12.dp)) {
        Avatar(face, 38.dp)
        Column(Modifier.weight(1f)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { Text(title, Modifier.weight(1f), Type.name, lines = 1); Text(words.times.short(found.date, java.time.LocalDate.now()), style = Type.tiny, color = colors.faint, lines = 1) }
            from?.let { Text(words.name(it), style = Type.small, lines = 1, color = colors.text.copy(alpha = 0.72f)) }
            Text(text, style = Type.small, color = colors.quiet, lines = 2)
        }
    }
}

/** Those whose title has each of the words at the beginning of one of its own. First the ones that begin with what was written. */
internal fun find(asked: String, lines: List<ChatLine>): List<ChatLine> {
    val parts = plain(asked).split(' ').filter { it.isNotEmpty() }
    return lines.filter { line -> val title = " " + plain(line.title); parts.all { " $it" in title } }.sortedBy { !plain(it.title).startsWith(parts.firstOrNull() ?: "") }
}

/** Without capitals and accents. */
private fun plain(text: String) = java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFD).replace(Regex("\\p{Mn}+"), "").lowercase().replace(Regex("[\\s\\p{Punct}]+"), " ").trim()

private const val FEW = 3
