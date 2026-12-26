package chat.inline.android

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.data.Lines
import chat.inline.core.engine.Link
import chat.inline.timeline.ListKind
import chat.inline.timeline.Timeline
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import chat.inline.timeline.Row as MessageRow

private class Page(val lines: Lines, val rows: List<MessageRow>)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(account: Account, chat: Long, kind: ListKind, onKind: (ListKind) -> Unit, onBack: () -> Unit) {
    val scope = rememberCoroutineScope(); val words = words(); val look = look(isSystemInDarkTheme())
    val listed by remember(chat) { account.chat(chat) }.collectAsStateWithLifecycle(null); val link by account.link.collectAsStateWithLifecycle()

    var limit by rememberSaveable { mutableIntStateOf(PAGE) }
    val page by remember(limit, words) {
        val names = HashMap<Long, String>(); var people = 0; var direct: Boolean? = null
        combine(account.lines(chat, limit), account.people, ::Pair).conflate().map { (lines, now) ->
            if (now != people) { names.clear(); people = now }
            if (direct == null) direct = account.chat(chat).first()?.let { it.person != null }
            val new = lines.lines.filterNot { it.message.out_ }.mapTo(HashSet()) { it.message.from_id } - names.keys
            if (direct != true && new.isNotEmpty()) account.users(new).forEach { (id, user) -> names[id] = user.fullName().ifBlank { words.nobody } }
            Page(lines, rows(lines.lines, names.takeIf { direct != true }, words))
        }.flowOn(Dispatchers.Default)
    }.collectAsStateWithLifecycle(null)
    // While a longer page is read, the shorter one stays on screen.
    var kept by remember { mutableStateOf<Page?>(null) }
    LaunchedEffect(page) { page?.let { kept = it } }
    val shown = page ?: kept

    LaunchedEffect(chat) { account.watch(chat) }
    val sent = shown?.lines?.lines.orEmpty().filter { it.sending == null }; val newest = sent.firstOrNull { !it.message.out_ }?.message?.id
    var visible by remember { mutableStateOf(false) }
    LifecycleResumeEffect(chat) { visible = true; onPauseOrDispose { visible = false } }
    val known = listed != null && sent.isNotEmpty()
    LaunchedEffect(newest, visible, link, known) {
        if (!visible || !known || link != Link.Online) return@LaunchedEffect
        // Marked as unread by hand, on any device: opening it takes that away. Marking it while it is open here doesn't come through this.
        val upTo = if (listed?.dialog?.unread_mark == true) sent.first().message.id else newest?.takeIf { it > (listed?.dialog?.read_max_id ?: 0) }
        if (upTo != null) quietly { account.read(chat, upTo) }
    }

    var loading by remember { mutableStateOf(false) }; var missing by remember { mutableStateOf(false) }
    val current by rememberUpdatedState(shown)
    // Reads what is shown now, not what was shown when the list was made.
    val older = remember(chat) { older@{
        val lines = current?.lines ?: return@older
        // Without a first one there is nothing to go back from: the newest ones are still being read.
        if (loading || lines.complete || lines.from == null) return@older
        // A longer page is on its way already when there are fewer than asked for.
        if (lines.more) { if (lines.lines.count { it.sending == null } >= limit) limit += PAGE; return@older }
        loading = true
        scope.launch { try { missing = !quietly { account.older(chat, lines) }; if (!missing) limit += PAGE } finally { loading = false } }
    } }
    // Too few to fill the screen: nobody can scroll to what is before them.
    val few = shown?.lines?.let { !it.complete && it.lines.size < FEW } == true
    LaunchedEffect(few, link) { if ((few || missing) && link == Link.Online) older() }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(linkText(account) ?: listed?.title().orEmpty(), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onBack) { Icon(painterResource(R.drawable.back), stringResource(R.string.back)) } },
                // Until one list is picked on a real phone.
                actions = { if (demo != null) TextButton({ onKind(ListKind.entries[(kind.ordinal + 1) % ListKind.entries.size]) }) { Text(kind.name) } },
            )
        },
        bottomBar = { Composer(Modifier.navigationBarsPadding().imePadding()) { account.send(chat, it) } },
    ) { padding ->
        Timeline(shown?.rows.orEmpty(), kind, look, PaddingValues(vertical = 8.dp), older, { row -> scope.launch { quietly { account.retry(row.key) } } }, Modifier.padding(padding))
    }
}

/** For what needs no answer on screen: it is done again when the reason for it comes up again. */
private suspend fun quietly(work: suspend () -> Unit): Boolean = try { work(); true } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { false }

@Composable
private fun Composer(modifier: Modifier, send: suspend (String) -> Unit) {
    val scope = rememberCoroutineScope(); var text by rememberSaveable { mutableStateOf("") }
    fun send() {
        val now = text.trim(); if (now.isEmpty()) return
        text = ""
        // Undispatched: it is on its way to the database before this screen can go away. If the phone is full, the text comes back.
        scope.launch(start = CoroutineStart.UNDISPATCHED) { try { send(now) } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { if (text.isEmpty()) text = now } }
    }
    Row(modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.Bottom) {
        TextField(
            text, { text = it }, Modifier.weight(1f), placeholder = { Text(stringResource(R.string.message)) }, maxLines = 6, shape = androidx.compose.foundation.shape.RoundedCornerShape(22.dp),
            colors = TextFieldDefaults.colors(focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent),
        )
        IconButton(::send, Modifier.padding(start = 4.dp, bottom = 4.dp), enabled = text.isNotBlank()) { Icon(painterResource(R.drawable.send), stringResource(R.string.send)) }
    }
}

private const val PAGE = 60
private const val FEW = 30
