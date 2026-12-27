package chat.inline.android

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.data.Lines
import chat.inline.core.data.Listed
import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.Link
import chat.inline.protocol.Message
import chat.inline.protocol.User
import chat.inline.protocol.UserStatus
import chat.inline.timeline.Held
import chat.inline.timeline.Picture
import chat.inline.timeline.Sent
import chat.inline.timeline.Spot
import chat.inline.timeline.Timeline
import chat.inline.timeline.TimelineActions
import chat.inline.timeline.TimelineState
import chat.inline.ui.Avatar
import chat.inline.ui.Badge
import chat.inline.ui.Choice
import chat.inline.ui.Fade
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.Question
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.Text
import chat.inline.ui.Type
import chat.inline.ui.tap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import chat.inline.timeline.Row as MessageRow

/** The messages of a chat as they are read for its screen. */
private class Page(val lines: Lines, val rows: List<MessageRow>)

private class Reading(private val account: Account, private val chat: Long) {
    private val names = HashMap<Long, User>(); private var people = -1

    /** [read]: what comes after it is new. */
    fun pages(limit: Int, words: Words, read: Long?): Flow<Page> {
        val rows = Rows(words)
        return combine(account.lines(chat, limit), account.people, Times.today, ::Triple).conflate().map { (lines, now, today) ->
            if (now != people) { names.clear(); people = now }
            val listed = account.chat(chat).filterNotNull().first(); val me = account.self.filterNotNull().first().id; val direct = listed.person != null; val all = lines.lines.map { it.message }
            val here = all.associateBy { it.id }; val answered = all.mapNotNullTo(HashSet()) { it.reply_to_msg_id }
            val quotes = answered.mapNotNull { here[it] }.associateBy<Message, Long, Message?>({ it.id }, { it }) + (answered - here.keys).let { if (it.isEmpty()) emptyMap() else account.quoted(chat, it) }
            val about = listed.chat.parent_message_id?.let { id -> listed.chat.parent_chat_id?.let { account.quoted(it, setOf(id))[id] } }
            val who = HashSet<Long>()
            for (message in all) { who += message.from_id; message.reactions?.reactions?.forEach { who += it.user_id }; message.replies?.recent_replier_user_ids?.let { who += it } }
            quotes.values.forEach { if (it != null) who += it.from_id }; about?.let { who += it.from_id }
            if (names.keys.containsAll(who).not()) names += account.users(who - names.keys)
            Page(lines, rows.of(lines, Around(me, direct, HashMap(names), quotes, read, about, today)))
        }
    }
}

@Composable
fun ChatScreen(core: Core, inline: Core.State.SignedIn, chat: Long, message: Long?, way: Way) {
    val account = inline.account; val scope = rememberCoroutineScope(); val words = LocalWords.current; val context = LocalContext.current; val density = LocalDensity.current
    val listed by remember(chat) { account.chat(chat) }.collectAsStateWithLifecycle(null); val link by account.link.collectAsStateWithLifecycle()

    // ---- what is read ----

    var limit by rememberSaveable { mutableIntStateOf(PAGE) }
    // Up to where it was read when the person came in. -1: there was nothing new. 0 is before the first message.
    var read by rememberSaveable { mutableStateOf<Long?>(null) }
    // While a longer page is read, the shorter one stays on screen.
    val pages = remember(chat) { MutableStateFlow<Page?>(null) }; val shown by pages.collectAsStateWithLifecycle(); val reading = remember(chat) { Reading(account, chat) }
    LifecycleStartEffect(chat, words) {
        val job = scope.launch(Dispatchers.Default) {
            val dialog = account.chat(chat).filterNotNull().first().dialog
            if (read == null) { val new = dialog.unread_count ?: 0; read = if (new > 0) dialog.read_max_id ?: 0 else -1; limit = maxOf(limit, minOf(new + 20, MOST_NEW)) }
            snapshotFlow { limit }.collectLatest { limit -> reading.pages(limit, words, read?.takeIf { it >= 0 }).collect { pages.value = it } }
        }
        onStopOrDispose { job.cancel() }
    }
    // Straight to the list: by way of the screen, what is sent would show 40 ms later.
    val rows = remember(pages) { pages.filterNotNull().map { it.rows } }
    LaunchedEffect(chat) { account.watch(chat) }

    val list = remember(chat) { TimelineState() }; var seen by remember(chat) { mutableLongStateOf(0) }; var visible by remember { mutableStateOf(false) }
    LifecycleResumeEffect(chat) { visible = true; onPauseOrDispose { visible = false } }
    val known = listed != null
    LaunchedEffect(seen, visible, link, known) {
        if (!visible || !known || seen == 0L || link != Link.Online) return@LaunchedEffect
        // Many come into sight one after the other.
        delay(250)
        // Marked as unread by hand, on any device: opening it takes that away. Marking it while it is open here doesn't come through this.
        if (listed?.dialog?.unread_mark == true || seen > (listed?.dialog?.read_max_id ?: 0)) quietly { account.read(chat, seen) }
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

    /** To a message, wherever it is. What is before it is brought first. */
    suspend fun go(id: Long) {
        if (list.go(id)) return
        var found: Int? = null; val known = quietly { found = account.reach(chat, id) }; val count = found
        if (count == null) { core.notices.show(words[if (known) R.string.deleted_message else R.string.no_connection]); return }
        limit = maxOf(limit, count + 20)
        repeat(100) { if (list.go(id)) return; delay(30) }
    }
    // Once: whoever comes back to the chat is where they left it.
    var there by rememberSaveable(message) { mutableStateOf(false) }
    LaunchedEffect(chat, message) { if (message != null && !there) { pages.filterNotNull().first(); go(message); there = true } }

    // ---- what is written ----

    val writing = rememberWriting(chat, inline.drafts)
    LifecycleStartEffect(chat) { onStopOrDispose { inline.drafts.set(chat, writing.draft()) } }
    LaunchedEffect(chat) { snapshotFlow { writing.draft() }.collectLatest { delay(1_000); inline.drafts.set(chat, it) } }
    LaunchedEffect(chat) {
        var last = 0L
        snapshotFlow { writing.text }.collect { text ->
            if (account.link.value != Link.Online || writing.editing != null) return@collect
            val now = System.nanoTime() / 1_000_000
            if (text.isNotBlank() && writing.touched) { if (now - last > 3_000) { last = now; quietly { account.typing(chat, true) } } } else if (last != 0L) { last = 0; quietly { account.typing(chat, false) } }
        }
    }
    fun leave() { val begun = writing.draft().isNotBlank(); way.back(); if (!begun) inline.act { quietly { tidy(chat) { inline.drafts.all.value[chat] != null } } } }
    // One that was made and not used goes again.
    val unused = listed?.let { it.chat.untitled == true && it.newest == null } == true
    BackHandler(unused) { leave() }

    // ---- what is done with a message ----

    var lifted by remember { mutableStateOf<Held?>(null) }; var doomed by remember { mutableStateOf<Message?>(null) }; var photo by remember { mutableStateOf<Picture?>(null) }
    fun message(row: MessageRow) = current?.lines?.lines?.find { it.key == row.key }?.message
    val actions = remember(chat) {
        object : TimelineActions {
            override fun older() = older.invoke()
            override fun seen(id: Long) { if (id > seen) seen = id }
            override fun take(): Sent? = writing.take()
            override fun retry(row: MessageRow) { scope.launch { quietly { account.retry(row.key) } } }
            override fun hold(held: Held) { lifted = held }
            override fun reply(row: MessageRow) { message(row)?.let(writing::reply) }
            override fun touch(row: MessageRow, spot: Spot) {
                when (spot) {
                    is Spot.Link -> open(context, spot.to)
                    is Spot.Quote -> scope.launch { go(spot.id) }
                    is Spot.Reaction -> inline.act { react(chat, row.id, spot.emoji, row.reactions.none { it.emoji == spot.emoji && it.mine }) }
                    is Spot.Replies -> way.go(Place.Chat(spot.chat))
                    is Spot.Picture -> spot.picture.link?.let { open(context, it) } ?: run { photo = spot.picture }
                    Spot.Face -> message(row)?.from_id?.let { person -> scope.launch { inline.attempt { way.go(Place.Chat(direct(person))) } } }
                }
            }
        }
    }

    // ---- on screen ----

    var high by remember { mutableIntStateOf(0) }
    // Read where the list is laid out and not here, so that nothing is put together anew while the keyboard moves.
    val below = WindowInsets.ime.union(WindowInsets.navigationBars); val top = WindowInsets.statusBars.asPaddingValues()
    Box {
        Screen(
            bar = { ChatBar(inline, chat, listed, link, way) { if (unused) leave() else way.back() } },
            bottom = {
                Fade(with(density) { (high + below.getBottom(density)).toDp() } + 16.dp, up = true)
                Column(Modifier.align(Alignment.BottomCenter).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)).windowInsetsPadding(below.only(WindowInsetsSides.Bottom)), horizontalAlignment = Alignment.End) {
                    ToNewest(list.far, listed?.dialog?.unread_count ?: 0, Modifier.padding(end = 14.dp, bottom = 8.dp)) { list.toNewest() }
                    Composer(writing, Modifier.onSizeChanged { high = it.height }, focus = unused) { text, reply, edited ->
                        if (edited == null) account.send(chat, text, reply)
                        else inline.act { try { edit(chat, edited.id, text, Source.kept(edited, text)) } catch (failed: CallFailed) { withContext(Dispatchers.Main) { writing.again(edited, text) }; throw failed } }
                    }
                }
            },
        ) { bar ->
            val room = remember(bar, below, density) { object : PaddingValues {
                override fun calculateTopPadding(): Dp = bar.calculateTopPadding()
                override fun calculateBottomPadding(): Dp = with(density) { (high + below.getBottom(density)).toDp() } + 6.dp
                override fun calculateLeftPadding(layoutDirection: LayoutDirection) = 0.dp
                override fun calculateRightPadding(layoutDirection: LayoutDirection) = 0.dp
            } }
            Timeline(rows, room, list, actions)
        }
        lifted?.let { now ->
            val of = message(now.row)
            MessageMenu(now, choices(now.row, of, listed, writing, account, scope, context, words, { doomed = it }) { about -> scope.launch { inline.attempt { way.go(Place.Chat(thread(chat, about))) } } }, { emoji, on -> inline.act { react(chat, now.row.id, emoji, on) } }) { list.release(); lifted = null }
        }
        photo?.let { PhotoView(it) { photo = null } }
    }
    doomed?.let { message -> Question(words[R.string.delete_message], words[R.string.delete_message_under], words[R.string.delete], words[R.string.cancel], onNo = { doomed = null }) { doomed = null; inline.act { delete(chat, setOf(message.id)) } } }
}

@Composable
private fun RowScope.ChatBar(inline: Core.State.SignedIn, chat: Long, listed: Listed?, link: Link, way: Way, back: () -> Unit) {
    val words = LocalWords.current; val account = inline.account; var more by remember { mutableStateOf(false) }
    RoundButton(Icons.Back, words[R.string.back], onTap = back)
    Row(Modifier.weight(1f).tap(RoundedCornerShape(22.dp), enabled = listed != null, label = words[R.string.info]) { way.go(Place.Info(chat)) }.padding(end = 8.dp), Arrangement.spacedBy(9.dp), Alignment.CenterVertically) {
        if (listed != null) {
            Avatar(listed.face(), 42.dp)
            Column {
                Text(listed.title(words), Modifier.semantics { heading() }, Type.name.copy(fontSize = 17.sp), lines = 1)
                under(inline, chat, listed, link, words)?.let { (text, live) -> Text(text, style = Type.tiny.copy(fontSize = 13.sp), color = if (live) Inline.colors.accent else Inline.colors.quiet, lines = 1) }
            }
        }
    }
    Box {
        RoundButton(Icons.More, words[R.string.more]) { more = true }
        if (listed != null) Menu(more, { more = false }, listOf(
            Choice(words[R.string.info], Icons.Info) { way.go(Place.Info(chat)) },
            Choice(words[if (listed.muted) R.string.unmute else R.string.mute], if (listed.muted) Icons.Bell else Icons.Mute) { inline.act { mute(chat, !listed.muted) } },
            Choice(words[if (listed.pinned) R.string.unpin else R.string.pin], if (listed.pinned) Icons.Unpin else Icons.Pin) { inline.act { pin(chat, !listed.pinned) } },
            if (listed.open) Choice(words[R.string.close], Icons.Close, apart = true) { way.back(); inline.act(R.string.closed, { open(chat, true); if (listed.pinned) pin(chat, true) }) { open(chat, false) } } else Choice(words[R.string.keep_open], Icons.Open, apart = true) { inline.act { open(chat, true) } },
            if (listed.archived) Choice(words[R.string.unarchive], Icons.Archive) { inline.act { archive(chat, false) } } else Choice(words[R.string.archive], Icons.Archive) { way.back(); inline.act(R.string.archived, { archive(chat, false) }) { archive(chat, true) } },
        ))
    }
}

/** What stands under the name, and whether it is about this very moment. */
@Composable
private fun under(inline: Core.State.SignedIn, chat: Long, listed: Listed, link: Link, words: Words): Pair<String, Boolean>? {
    val account = inline.account; val shown by inline.lists.shown.collectAsStateWithLifecycle()
    val doing by account.doing.collectAsStateWithLifecycle(); val present by account.present.collectAsStateWithLifecycle(); val here = doing[chat].orEmpty()
    var names by remember { mutableStateOf(emptyMap<Long, User>()) }
    LaunchedEffect(here) { val new = here.mapTo(HashSet()) { it.person } - names.keys; if (new.isNotEmpty() && listed.person == null) names = names + account.users(new) }
    if (link == Link.Waiting) return words[R.string.offline] to false
    if (link == Link.Connecting) return words[R.string.connecting] to false
    if (here.isNotEmpty()) return (if (listed.person != null) words[R.string.typing] else if (here.size == 1) names[here[0].person]?.let { words.with(R.string.is_typing, it.first_name?.trim()?.ifEmpty { null } ?: words.name(it)) } ?: words[R.string.typing] else words.count(R.plurals.are_typing, here.size)) to true
    // Where it belongs: a thread under a message to that chat, and any other to its space.
    val person = listed.person ?: return (listed.chat.parent_chat_id?.let { parent -> shown.lines.find { it.id == parent }?.title } ?: shown.spaces.find { it.id == listed.chat.space_id }?.name)?.let { it to false }
    if (person.bot == true) return null
    return presence(present[person.id] ?: person.status, words)?.let { it to false }
}

fun presence(status: UserStatus?, words: Words): String? {
    if (status?.online == UserStatus.Status.ONLINE) return words[R.string.online]
    val at = status?.last_online?.date ?: return null
    return words.with(R.string.last_seen, words.times.short(at, java.time.LocalDate.now()))
}

@Composable
private fun ToNewest(shown: Boolean, new: Int, modifier: Modifier, onTap: () -> Unit) {
    val words = LocalWords.current; val from = TransformOrigin(0.5f, 1f)
    AnimatedVisibility(shown, modifier, enter = fadeIn(spring(1f, 900f)) + scaleIn(spring(0.8f, 600f), 0.5f, from), exit = fadeOut(spring(1f, 1400f)) + scaleOut(spring(1f, 1400f), 0.6f, from)) {
        Box(contentAlignment = Alignment.TopCenter) { RoundButton(Icons.Down, words[R.string.to_newest], size = 42.dp, iconSize = 20.dp, onTap = onTap); if (new > 0) Badge(new, Modifier.offset(y = (-7).dp)) }
    }
}

/** What can be done with a message. */
private fun choices(row: MessageRow, message: Message?, chat: Listed?, writing: Writing, account: Account, scope: kotlinx.coroutines.CoroutineScope, context: Context, words: Words, delete: (Message) -> Unit, thread: (Message) -> Unit): List<Choice> = buildList {
    val text = message?.message?.takeIf { it.isNotBlank() }
    val copy = text?.let { Choice(words[R.string.copy], Icons.Copy) { copy(context, it) } }
    when (row.state) {
        MessageRow.State.Failed -> { add(Choice(words[R.string.try_again], Icons.Retry) { scope.launch { quietly { account.retry(row.key) } } }); copy?.let(::add); add(Choice(words[R.string.delete], Icons.Trash, danger = true, apart = true) { scope.launch { quietly { account.discard(row.key) } } }) }
        MessageRow.State.Sending -> { copy?.let(::add); add(Choice(words[R.string.dont_send], Icons.Close, danger = true) { scope.launch { quietly { account.discard(row.key) } } }) }
        else -> if (message != null && row.id > 0) {
            add(Choice(words[R.string.reply], Icons.Reply) { writing.reply(message) })
            if (chat?.chat?.parent_message_id == null) add(Choice(words[R.string.reply_in_thread], Icons.Thread) { thread(message) })
            copy?.let(::add)
            if (row.out && text != null && message.fwd_from == null) add(Choice(words[R.string.edit], Icons.Edit) { writing.edit(message) })
            if (row.out) add(Choice(words[R.string.delete], Icons.Trash, danger = true, apart = true) { delete(message) })
        }
    }
}

fun copy(context: Context, text: String) = context.getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(null, text))

/** Only web pages and mails: whoever wrote the message picked the address. */
fun open(context: Context, address: String) {
    if (listOf("https://", "http://", "mailto:").none { address.startsWith(it, ignoreCase = true) }) return
    try { context.startActivity(Intent(if (address.startsWith("mailto:", ignoreCase = true)) Intent.ACTION_SENDTO else Intent.ACTION_VIEW, Uri.parse(address))) } catch (_: ActivityNotFoundException) {}
}

/** For what needs no answer on screen: it is done again when the reason for it comes up again. */
suspend fun quietly(work: suspend () -> Unit): Boolean = try { work(); true } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { false }

private const val PAGE = 60
private const val FEW = 30
private const val MOST_NEW = 400
