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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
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
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.data.Lines
import chat.inline.core.engine.Link
import chat.inline.timeline.Timeline
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import chat.inline.timeline.Row as MessageRow

private class Page(val lines: Lines, val rows: List<MessageRow>)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(account: Account, chat: Long, onBack: () -> Unit) {
    val scope = rememberCoroutineScope(); val words = words(); val look = look(isSystemInDarkTheme())
    val listed by remember(chat) { account.chat(chat) }.collectAsStateWithLifecycle(null); val link by account.link.collectAsStateWithLifecycle()

    var limit by rememberSaveable { mutableIntStateOf(PAGE) }
    // While a longer page is read, the shorter one stays on screen.
    val pages = remember(chat) { MutableStateFlow<Page?>(null) }; val shown by pages.collectAsStateWithLifecycle()
    LifecycleStartEffect(chat, words) {
        val names = HashMap<Long, String>(); var people = 0; var direct: Boolean? = null
        val reading = scope.launch(Dispatchers.Default) { snapshotFlow { limit }.collectLatest { limit -> combine(account.lines(chat, limit), account.people, ::Pair).conflate().map { (lines, now) ->
            if (now != people) { names.clear(); people = now }
            if (direct == null) direct = account.chat(chat).first()?.let { it.person != null }
            val new = lines.lines.filterNot { it.message.out_ }.mapTo(HashSet()) { it.message.from_id } - names.keys
            if (direct != true && new.isNotEmpty()) account.users(new).forEach { (id, user) -> names[id] = user.fullName().ifBlank { words.nobody } }
            Page(lines, rows(lines.lines, names.takeIf { direct != true }, words))
        }.collect { pages.value = it } } }
        onStopOrDispose { reading.cancel() }
    }
    // Straight to the list: by way of the screen, what is sent would show 40 ms later.
    val rows = remember(pages) { pages.filterNotNull().map { it.rows } }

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

    val field = remember { Field() }
    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(linkText(account) ?: listed?.title().orEmpty(), maxLines = 1, overflow = TextOverflow.Ellipsis) },
                navigationIcon = { IconButton(onBack) { Icon(painterResource(R.drawable.back), stringResource(R.string.back)) } },
            )
        },
        bottomBar = { Composer(Modifier.navigationBarsPadding().imePadding(), field) { account.send(chat, it) } },
    ) { padding ->
        Timeline(rows, look, PaddingValues(vertical = 8.dp), older, { row -> scope.launch { quietly { account.retry(row.key) } } }, field::take, Modifier.padding(padding))
    }
}

/** For what needs no answer on screen: it is done again when the reason for it comes up again. */
private suspend fun quietly(work: suspend () -> Unit): Boolean = try { work(); true } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { false }

/** Where messages are written, and what to do when the list has taken one from there. */
private class Field {
    var place: Rect? = null; var taken: () -> Unit = {}
    fun take(): Rect? { taken(); return place }
}

/** What is being written. [going]: it was sent as [sent], and is still in the field. When the phone is turned just then, it doesn't come back. */
private class Draft(text: String) {
    var text by mutableStateOf(text); var going: Any? = null; var sent = ""
    fun left() = if (going != null) text.removePrefix(sent) else text
    companion object { val saver = Saver<Draft, String>({ it.left() }, ::Draft) }
}

@Composable
private fun Composer(modifier: Modifier, field: Field, send: suspend (String) -> Unit) {
    val scope = rememberCoroutineScope(); val draft = rememberSaveable(saver = Draft.saver) { Draft("") }
    fun send() {
        val now = draft.text; if (now.isBlank() || draft.going != null) return
        val going = Any(); draft.going = going; draft.sent = now
        // Of this one only: the next can be on its way when the last line below runs.
        val clear = { if (draft.going === going) { draft.text = draft.left(); draft.going = null } }
        // The words stay in the field until the list takes them from there. Without a list that does, they go when they are in the database.
        // If the phone is full, they just stay. Undispatched: it is on its way there before this screen can go away.
        field.taken = clear
        scope.launch(start = CoroutineStart.UNDISPATCHED) { try { send(now.trim()); delay(100); clear() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { if (draft.going === going) draft.going = null } }
    }
    Row(modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.Bottom) {
        TextField(
            draft.text, { draft.text = it }, Modifier.weight(1f).onGloballyPositioned { field.place = it.boundsInWindow() }, placeholder = { Text(stringResource(R.string.message)) }, maxLines = 6, shape = androidx.compose.foundation.shape.RoundedCornerShape(22.dp),
            colors = TextFieldDefaults.colors(focusedContainerColor = MaterialTheme.colorScheme.surfaceContainer, unfocusedContainerColor = MaterialTheme.colorScheme.surfaceContainer, focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent),
        )
        IconButton(::send, Modifier.padding(start = 4.dp, bottom = 4.dp), enabled = draft.text.isNotBlank()) { Icon(painterResource(R.drawable.send), stringResource(R.string.send)) }
    }
}

private const val PAGE = 60
private const val FEW = 30
