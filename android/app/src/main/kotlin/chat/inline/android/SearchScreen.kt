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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.Found
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Link
import chat.inline.core.engine.NoAnswer
import chat.inline.protocol.User
import chat.inline.ui.Avatar
import chat.inline.ui.CardRow
import chat.inline.ui.Empty
import chat.inline.ui.Face
import chat.inline.ui.FaceRow
import chat.inline.ui.HideKeyboard
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.SearchField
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
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row

/** What the server found for some words. [failed]: what to say when it couldn't be asked. */
internal class Results(val people: List<User> = emptyList(), val messages: List<Found> = emptyList(), val names: Map<Long, User> = emptyMap(), val failed: Int? = null)

/** Someone looks for something, in all chats or in one. It outlives the page: whoever comes back from what was found finds the rest as it was. */
@Stable internal class Looking(private val account: Account, private val chat: Long? = null) {
    var results by mutableStateOf<Results?>(null); private set
    var busy by mutableStateOf(false); private set
    /** Every chat that fits is shown, and not only the first few. */
    var more by mutableStateOf(false)
    /** What is in the field, and what [results] are for: someone can have gone before the server answered. */
    var words = ""; private set
    private var answered = ""

    /** Runs as long as these words are in the field. True if they are others than before. */
    suspend fun look(asked: String, begun: () -> Unit) {
        if (asked != words) { words = asked; more = false; begun(); if (asked.isEmpty()) results = null } else if (answered == asked && results?.failed == null && results != null) return
        val clean = clean(asked); val name = asked.removePrefix("@")
        if (clean.length < 2 && name.length < 2) { busy = false; if (asked.isNotEmpty()) results = Results(); answered = asked; return }
        busy = true
        try {
            delay(220)
            while (true) {
                results = try {
                    // Without a connection it says so soon, and goes on by itself when there is one.
                    if (!account.online()) throw ConnectionLost()
                    coroutineScope {
                        val people = async { if (chat != null || name.length < 2) emptyList() else account.people(name) }; val messages = async { if (clean.length < 2 || asked.startsWith("@")) emptyList() else account.messages(clean, chat) }
                        val found = messages.await(); Results(people.await(), found, account.users(found.mapTo(HashSet()) { it.from }))
                    }
                } catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { Results(failed = if (trouble is ConnectionLost || trouble is NoAnswer) R.string.no_connection else R.string.refused) }
                answered = asked; if (results?.failed != R.string.no_connection) break
                busy = false; account.link.first { it != Link.Online }; account.link.first { it == Link.Online }; busy = true
            }
        } finally { busy = false }
    }

    companion object {
        /** The server takes eight words, no signs that stand for others, and quotes only in pairs. */
        fun clean(asked: String): String = asked.replace('*', ' ').let { if (it.count { c -> c == '"' } % 2 == 1) it.replace('"', ' ') else it }.split(Regex("\\s+")).filter { it.isNotEmpty() }.take(8).joinToString(" ")
    }
}

/** Chats that are on the phone at once, and people and messages from the server a moment later. */
@Composable
internal fun SearchResults(looking: Looking, query: String, inline: Core.State.SignedIn, lines: List<ChatLine>, list: LazyListState, padding: PaddingValues, /** In this one only. */ within: Long? = null, onOpen: (Long, Long?) -> Unit) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); val asked = query.trim(); val now = looking.results; val busy = looking.busy
    LaunchedEffect(asked) { looking.look(asked) { list.requestScrollToItem(0) } }
    val chats = remember(asked, lines) { if (asked.isEmpty() || within != null) emptyList() else find(asked, lines) }; val titles = remember(lines) { lines.associateBy { it.id } }
    if (asked.isEmpty()) return Empty(Icons.Search, words[if (within != null) R.string.find_in_chat else R.string.search_empty], Modifier.fillMaxSize().imePadding(), if (within != null) null else words[R.string.search_empty_under])
    val nothing = !busy && now != null && now.people.isEmpty() && now.messages.isEmpty(); val mail = asked.takeIf { within == null && nothing && now.failed == null && MAIL.matches(it) }
    if (chats.isEmpty() && nothing && mail == null) return Empty(Icons.Search, words[now.failed ?: R.string.nothing_found], Modifier.fillMaxSize().imePadding())
    HideKeyboard(list)
    LazyColumn(Modifier.fillMaxSize().imePadding(), list, contentPadding = padding) {
        part(chats, words[R.string.chats]) {
            items(if (looking.more) chats else chats.take(FEW), key = { "chat ${it.id}" }) { line -> FaceRow(line.face, line.title, under = line.text, size = 38.dp, side = 24.dp, onTap = { onOpen(line.id, null) }) }
            if (!looking.more && chats.size > FEW) item(key = "more") { TextButton(words[R.string.show_more], Modifier.padding(start = 10.dp)) { looking.more = true } }
        }
        part(now?.people.orEmpty(), words[R.string.people]) {
            items(now!!.people, key = { "person ${it.id}" }) { user -> FaceRow(user.face(), words.name(user), under = user.username?.ifBlank { null }?.let { "@$it" }, size = 38.dp, side = 24.dp, onTap = { scope.launch { inline.soon { onOpen(direct(user.id), null) } } }) }
        }
        part(now?.messages.orEmpty(), words[R.string.messages]) {
            items(now!!.messages, key = { "message ${it.chat} ${it.message}" }) { found ->
                val line = titles[found.chat]; val from = now.names[found.from]
                if (within != null) FoundRow(found, from?.face() ?: Unknown, words.name(from), null, words) { onOpen(found.chat, found.message) } else FoundRow(found, line?.face ?: Unknown, line?.title ?: words[R.string.untitled], from, words) { onOpen(found.chat, found.message) }
            }
        }
        if (mail != null) item(key = "mail") { CardRow(words.with(R.string.invite_someone, mail), Modifier.padding(horizontal = 8.dp), icon = { Icon(Icons.Mail, null, color = Inline.colors.accent) }, under = words[R.string.invite_under], last = true, onTap = { scope.launch { inline.soon { onOpen(invite(mail), null) } } }) }
        // What there is on the phone, and that there could be more.
        now?.failed?.let { why -> item(key = "failed") { Text(words[why], Modifier.fillMaxWidth().padding(24.dp), Type.small, Inline.colors.quiet, align = TextAlign.Center) } }
        if (busy) item(key = "busy") { Box(Modifier.fillMaxWidth().padding(24.dp), Alignment.Center) { Spinner(color = Inline.colors.quiet) } }
    }
}

/** Looks for messages in one chat. */
@Composable
internal fun FindScreen(inline: Core.State.SignedIn, chat: Long, way: Way) {
    val words = LocalWords.current; var query by rememberSaveable { mutableStateOf("") }; val looking = remember(chat) { Looking(inline.account, chat) }; val shown by inline.lists.shown.collectAsStateWithLifecycle(); val list = rememberLazyListState()
    Screen(bar = { RoundButton(Icons.Back, words[R.string.back], onTap = way::back); SearchField(query, { query = it }, words[R.string.search], words[R.string.clear], Modifier.weight(1f), asked = 1) }) { room ->
        SearchResults(looking, query, inline, shown.lines, list, room, within = chat) { to, message -> way.go(Place.Chat(to, message)) }
    }
}

internal val MAIL = Regex("[^\\s@]+@[^\\s@]+\\.[^\\s@]{2,}")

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
    val parts = plain(asked).split(' ').filter { it.isNotEmpty() }; val start = parts.firstOrNull() ?: ""
    // Each title is made plain once: there can be thousands, and this runs with every letter.
    val (first, others) = lines.map { it to " " + plain(it.title) }.filter { (_, title) -> parts.all { " $it" in title } }.partition { (_, title) -> title.startsWith(start, 1) }
    return (first + others).map { it.first }
}

/** Without capitals and accents. */
private fun plain(text: String) = java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFD).replace(ACCENTS, "").lowercase().replace(GAPS, " ").trim()
private val ACCENTS = Regex("\\p{Mn}+")
private val GAPS = Regex("[\\s\\p{Punct}]+")

private const val FEW = 3
