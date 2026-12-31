package chat.inline.android

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.TooFar
import chat.inline.core.data.Listed
import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Link
import chat.inline.protocol.AgentRunState
import chat.inline.protocol.DialogFollowMode
import chat.inline.protocol.Message
import chat.inline.protocol.MessageAction
import chat.inline.protocol.Reaction
import chat.inline.protocol.UpdateComposeAction.ComposeAction
import chat.inline.protocol.User
import chat.inline.protocol.UserStatus
import chat.inline.timeline.Attached
import chat.inline.timeline.Held
import chat.inline.timeline.Row as MessageRow
import chat.inline.timeline.Sent
import chat.inline.timeline.Spot
import chat.inline.timeline.Timeline
import chat.inline.timeline.TimelineActions
import chat.inline.timeline.TimelineState
import chat.inline.ui.Avatar
import chat.inline.ui.Badge
import chat.inline.ui.Choice
import chat.inline.ui.Fade
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.Question
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.Shapes
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.TitleBar
import chat.inline.ui.Type
import chat.inline.ui.floating
import chat.inline.ui.tap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.yield

@Composable
internal fun ChatScreen(core: Core, inline: Core.State.SignedIn, chat: Long, message: Long?, way: Way) {
    val account = inline.account; val scope = rememberCoroutineScope(); val words = LocalWords.current; val context = LocalContext.current; val density = LocalDensity.current
    val listed by remember(chat) { account.chat(chat) }.collectAsStateWithLifecycle(null); val link by account.link.collectAsStateWithLifecycle()

    // ---- what is read ----

    var limit by rememberSaveable { mutableIntStateOf(PAGE) }
    // Up to where it was read when the person came in. -1: there was nothing new. 0 is before the first message.
    var read by rememberSaveable { mutableStateOf<Long?>(null) }
    // While a longer page is read, the shorter one stays on screen.
    val pages = remember(chat) { MutableStateFlow<Page?>(null) }; val page = pages.collectAsStateWithLifecycle(); val reading = remember(chat) { Reading(account, chat) }
    val writing = rememberWriting(chat, inline)
    val deeds = remember(chat) { Deeds(core, inline, chat, context, scope, { pages.value }, writing::add, way::go) }
    LifecycleStartEffect(chat, words) {
        val job = scope.launch(Dispatchers.Default) {
            val dialog = account.chat(chat).filterNotNull().first().dialog
            if (read == null) { val new = dialog.unread_count ?: 0; read = if (new > 0) dialog.read_max_id ?: 0 else -1; limit = maxOf(limit, minOf(new + 20, MOST_NEW)) }
            snapshotFlow { limit }.collectLatest { limit -> reading.pages(limit, words, read?.takeIf { it >= 0 }, deeds.open).collect { pages.value = it } }
        }
        onStopOrDispose { job.cancel() }
    }
    // Straight to the list: by way of the screen, what is sent would show 40 ms later.
    val rows = remember(pages) { pages.filterNotNull().map { it.rows } }; val live = remember(deeds) { deeds.live(pages.filterNotNull()) }
    LaunchedEffect(chat) { account.watch(chat) }

    val list = remember(chat) { TimelineState() }; var seen by remember(chat) { mutableLongStateOf(0) }; var visible by remember { mutableStateOf(false) }
    LifecycleResumeEffect(chat) { visible = true; core.bell.looking(chat); onPauseOrDispose { visible = false; core.bell.left(chat, listed?.dialog?.read_max_id ?: 0) } }
    val known = listed != null; val dialog by rememberUpdatedState(listed?.dialog)
    LaunchedEffect(visible, link, known) {
        if (!visible || !known || link != Link.Online) return@LaunchedEffect
        // Many come into sight one after the other. Watched here, so that the screen isn't put together anew for each of them.
        snapshotFlow { seen to (page.value?.lines?.let { it.complete && it.lines.isEmpty() } == true) }.collectLatest { (to, empty) ->
            // Without a message there is nothing to have seen, but it can be marked all the same.
            if (to == 0L) { if (empty && dialog?.unread_mark == true) quietly { account.read(chat) }; return@collectLatest }
            delay(250)
            // Marked as unread by hand, on any device: opening it takes that away. Marking it while it is open here doesn't come through this.
            if (dialog?.unread_mark == true || to > (dialog?.read_max_id ?: 0)) quietly { account.read(chat, to) }
        }
    }

    // What mentions the person, or is a reaction to something of theirs, is read when it was in sight. A list that stands still says nothing, so it is asked.
    val meant by remember(chat) { account.meant.map { it[chat] }.distinctUntilChanged() }.collectAsStateWithLifecycle(null)
    LaunchedEffect(chat, visible, link) {
        if (!visible || link != Link.Online) return@LaunchedEffect
        while (true) {
            // Not one of the keys above: saying that something was seen changes it, and would end this halfway.
            val open = snapshotFlow { meant?.let { it.mentions + it.reactions }.orEmpty() }.first { it.isNotEmpty() }.toHashSet()
            delay(300); val here = list.inSight().filter { it in open }; if (here.isNotEmpty()) delay(if (quietly { account.saw(chat, here) }) 1_000 else 15_000)
        }
    }

    // What is small enough for the network comes by itself once someone sees it, one after the other.
    LaunchedEffect(chat, visible, link) {
        if (!visible || link != Link.Online) return@LaunchedEffect; val done = HashSet<String>()
        while (true) {
            val some = snapshotFlow { page.value?.things.orEmpty().filter { it.id !in done && it.message.id > 0 } }.first { it.isNotEmpty() }
            val here = list.inSight(); val next = some.lastOrNull { it.message.id in here }; if (next == null) { delay(500); continue }
            done += next.id; if (!core.files.stopped(next.id) && core.loads.may(next) && withContext(Dispatchers.IO) { deeds.here(next) } == null) deeds.file(next)
        }
    }

    var loading by remember { mutableStateOf(false) }; var missing by remember { mutableStateOf(false) }
    // Reads what is shown now, not what was shown when the list was made.
    val older = remember(chat) { older@{
        val lines = pages.value?.lines ?: return@older
        // Without a first one there is nothing to go back from: the newest ones are still being read.
        if (loading || lines.complete || lines.from == null) return@older
        // A longer page is on its way already when there are fewer than asked for.
        if (lines.more) { if (lines.lines.count { it.sending == null } >= limit) limit += PAGE; return@older }
        loading = true
        scope.launch { try { missing = !quietly { account.older(chat, lines) }; if (!missing) limit += PAGE } finally { loading = false } }
    } }
    // Too few to fill the screen: nobody can scroll to what is before them.
    val few by remember(page) { derivedStateOf { page.value?.lines?.let { !it.complete && it.lines.size < FEW } == true } }
    LaunchedEffect(few, link) { if ((few || missing) && link == Link.Online) older() }

    /** To a message, wherever it is. What is before it is brought first. */
    suspend fun go(id: Long) {
        if (list.go(id)) return
        var found: Int? = null; var far = false; val known = quietly { try { found = account.reach(chat, id) } catch (_: TooFar) { far = true } }; val count = found
        if (far) { core.notices.show(words[R.string.too_far]); return }
        if (count == null) { core.notices.show(words[if (known) R.string.deleted_message else R.string.no_connection]); return }
        limit = maxOf(limit, count + 20)
        repeat(100) { if (list.go(id)) return; delay(30) }
    }
    // Nothing is here yet. Mostly that is over before anyone sees it.
    val blank by remember(page) { derivedStateOf { page.value?.lines?.let { it.lines.isEmpty() && !it.complete } != false } }; var long by remember { mutableStateOf(false) }; LaunchedEffect(blank) { long = false; if (blank) { delay(700); long = true } }
    // Once: whoever comes back to the chat is where they left it.
    var there by rememberSaveable(message) { mutableStateOf(false) }
    LaunchedEffect(chat, message) { if (message != null && !there) { pages.filterNotNull().first(); go(message); there = true } }

    // ---- what is written ----

    fun prepare(one: Picked) {
        fun note() { if (writing.whole && one in writing.picked) inline.drafts.files(chat, writing.picked) }
        // Also when the page is left meanwhile: what is picked stays with what is written.
        one.work = inline.lasting.launch {
            val parcel = try { core.attach.prepare(one, words, ::note) } catch (trouble: NotSent) { writing.picked.remove(one); launch { core.notices.show(if (one.name.isEmpty()) words[trouble.say] else words.with(R.string.not_attached, one.name, words[trouble.say])) }; return@launch }
            // It can have been left out while it was made ready.
            val left = one.waiting?.takeIf { it != parcel.file }; val here = one in writing.picked; if (here) { one.parcel = parcel; note() }
            withContext(Dispatchers.IO) { if (!here) { parcel.file.delete(); parcel.first?.delete() } else if (left != null) inline.drafts.settle(); left?.delete() }
        }
    }
    fun pick(from: Uri, how: Picked.How) { val one = Picked(from, how); writing.picked += one; prepare(one) }
    // What was still being made ready when the app was ended.
    LaunchedEffect(writing.whole) { writing.picked.forEach { if (it.parcel == null && it.work == null) prepare(it) } }
    val attach = attachments(core, words, ::pick)
    LaunchedEffect(chat) { core.given(chat) { what -> what.forward?.let(writing::forward); if (what.text.isNotEmpty()) writing.add(what.text); what.files.forEach { pick(it, Picked.How.Look) } } }
    LaunchedEffect(chat) { snapshotFlow { writing.whole to writing.picked.map { Triple(it, it.parcel, it.waiting) } }.collect { (whole, all) -> if (whole) inline.drafts.files(chat, all.map { it.first }) } }
    LifecycleStartEffect(chat) { onStopOrDispose { inline.drafts.set(chat, writing.draft(), writing.names()) } }
    LaunchedEffect(chat) { snapshotFlow { writing.draft() to writing.names() }.collectLatest { (text, names) -> delay(1_000); inline.drafts.set(chat, text, names) } }
    LaunchedEffect(chat) {
        var last = 0L
        snapshotFlow { writing.text }.drop(1).collect { text ->
            if (account.link.value != Link.Online || writing.editing != null) return@collect
            val now = System.nanoTime() / 1_000_000
            if (text.isNotBlank() && writing.touched) { if (now - last > 3_000) { last = now; quietly { account.typing(chat, ComposeAction.TYPING) } } } else if (last != 0L) { last = 0; quietly { account.typing(chat, ComposeAction.NONE) } }
        }
    }
    val speaks = core.recorder.live?.into === writing
    LaunchedEffect(speaks) { if (speaks) try { while (true) { quietly { account.typing(chat, ComposeAction.RECORDING_VOICE) }; delay(3_000) } } finally { inline.act { quietly { typing(chat, ComposeAction.NONE) } } } }
    fun leave() { val begun = writing.begun || core.recorder.live?.into === writing; way.back(); if (!begun) inline.act { quietly { tidy(chat) { inline.drafts.all.value[chat] != null } } } }
    // One that was made and not used goes again.
    val unused = listed?.let { it.chat.untitled == true && it.newest == null } == true
    BackHandler(unused) { leave() }

    // ---- what is done with a message ----

    var lifted by remember { mutableStateOf<Held?>(null) }; var doomed by remember { mutableStateOf<List<MessageRow>?>(null) }; var selecting by remember { mutableStateOf<Pair<MessageRow, String>?>(null) }; var answers by remember { mutableStateOf<Message?>(null) }; var emoji by remember { mutableStateOf<Long?>(null) }
    // Whoever looks after a space can take away what others wrote in it. Outside of one anybody can, as the server sees it.
    val space = listed?.chat?.space_id; val leads by produceState(space == null, space, link) { value = space == null; if (space != null && link == Link.Online) quietly { value = account.leads(space) } }
    BackHandler(list.picked != null) { list.picked = null }
    fun message(row: MessageRow) = pages.value?.message(row)
    fun ack(row: MessageRow) { inline.act { ack(chat, row.id, row.acks?.mine != true) } }
    fun react(row: MessageRow, sign: String) { inline.act { react(chat, row.id, sign, row.reactions.none { it.emoji == sign && it.mine }) } }
    val actions = remember(chat) {
        object : TimelineActions {
            override fun older() = older.invoke()
            override fun seen(id: Long) { if (id > seen) seen = id }
            override fun take(): Sent? = writing.take()
            override fun retry(row: MessageRow) { scope.launch { quietly { row.keys().forEach { account.retry(it) } } } }
            override fun seek(file: Attached, to: Float) = deeds.seek(file.key, to)
            override fun hold(held: Held) { lifted = held }
            override fun pick(row: MessageRow) { list.picked = list.picked?.let { if (row.key in it) it - row.key else if (it.size < MOST_PICKED) it + row.key else it } }
            override fun reply(row: MessageRow) { message(row)?.let(writing::reply) }
            override fun twice(row: MessageRow): Boolean {
                when (core.twice.value) { Core.Twice.Nothing -> return false; Core.Twice.Ack -> ack(row); Core.Twice.Reply -> reply(row); Core.Twice.Heart -> react(row, "❤️"); Core.Twice.ThumbsUp -> react(row, "👍"); Core.Twice.Emoji -> emoji = row.id }
                return true
            }
            override fun touch(row: MessageRow, spot: Spot) {
                when (spot) {
                    is Spot.Link -> if (!deeds.follow(spot.to)) open(context, spot.to)
                    is Spot.Quote -> scope.launch { go(spot.id) }
                    is Spot.Reaction -> react(row, spot.emoji)
                    // The message that a thread is about leads back to where it was written.
                    is Spot.Replies -> way.go(Place.Chat(spot.chat, if (row.key == Rows.ABOUT) message(row)?.id else null))
                    is Spot.Picture -> deeds.view(spot.picture)
                    is Spot.File -> deeds.touch(spot.file.key)
                    is Spot.Press -> deeds.press(row, spot.press.id)
                    is Spot.Fold -> deeds.fold(row, spot.fold.id, spot.fold.open)
                    Spot.Ack -> ack(row)
                    Spot.Face -> message(row)?.from_id?.let { person -> scope.launch { inline.soon { way.go(Place.Chat(direct(person))) } } }
                }
            }
        }
    }

    // ---- on screen ----

    var high by remember { mutableIntStateOf(0) }
    val pins by account.pins.collectAsStateWithLifecycle(); val pinned = pins[chat].orEmpty(); val above by rememberUpdatedState(if (pinned.isEmpty()) 0.dp else PINNED + 6.dp)
    val sessions by account.sessions.collectAsStateWithLifecycle(); val busy = sessions[chat].orEmpty().filter { it.state?.run_state in BUSY }
    val mentions = mentions(account, chat, listed, writing); val commands = commands(account, chat, listed, writing, link)
    // Read where the list is laid out and not here, so that nothing is put together anew while the keyboard moves.
    val below = WindowInsets.ime.union(WindowInsets.navigationBars); val picked = list.picked
    Box {
        Screen(
            bar = { if (picked != null) TitleBar(words.count(R.plurals.picked, picked.size), words[R.string.cancel], { list.picked = null }, Icons.Close) else ChatBar(core, inline, chat, listed, link, way) { if (unused) leave() else way.back() } },
            bottom = {
                Fade(with(density) { (high + below.getBottom(density)).toDp() } + 16.dp, up = true)
                Column(Modifier.align(Alignment.BottomCenter).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)).windowInsetsPadding(below.only(WindowInsetsSides.Bottom)), horizontalAlignment = Alignment.End) {
                    if (picked != null) { PickedBar(page.value, picked, words, Modifier.onSizeChanged { high = it.height }, leads, { rows -> copy(context, rows.mapNotNull { row -> message(row)?.message?.ifBlank { null } }.joinToString("\n\n")); list.picked = null; if (android.os.Build.VERSION.SDK_INT < 33) scope.launch { core.notices.show(words[R.string.copied]) } }, { rows -> core.handed = Handed(forward = Forward(chat, rows.flatMap { it.ids }.sorted(), message(rows.first())?.let(words::preview).orEmpty())); list.picked = null; way.go(Place.Pick) }) { rows -> doomed = rows }; return@Column }
                    val mentioned = meant?.mentions ?: emptyList(); val liked = meant?.reactions ?: emptyList()
                    Meaning(Icons.Heart, if (meant == null) listed?.dialog?.unread_reactions_count ?: 0 else liked.size, words[R.string.to_reaction], words[R.string.mark_all_read], { inline.act { sawAll(chat, reactions = true) } }) { liked.firstOrNull()?.let { scope.launch { go(it) } } }
                    Meaning(Icons.At, if (meant == null) listed?.dialog?.unread_mentions_count ?: 0 else mentioned.size, words[R.string.to_mention], words[R.string.mark_all_read], { inline.act { sawAll(chat, reactions = false) } }) { mentioned.firstOrNull()?.let { scope.launch { go(it) } } }
                    ToNewest(list.far, listed?.dialog?.unread_count ?: 0, Modifier.padding(end = 14.dp, bottom = 8.dp)) { list.toNewest() }
                    Mentions(mentions, words, Modifier.padding(bottom = 2.dp)) { one -> writing.mention(one.person); if (!one.inside) inline.act { add(chat, one.person.id); askMembers(chat) } }
                    Commands(commands, Modifier.padding(bottom = 2.dp)) { writing.command(it) }
                    val stopping = if (busy.isEmpty()) null else Stopping(busy.all { it.state?.run_state == AgentRunState.AGENT_RUN_STATE_STOPPING }) { busy.forEach { one -> inline.act { stop(one.id) } } }
                    val speech = remember(chat) { Speech(core.recorder, core.sound, core.notices) { inline.drafts.voice(chat, it) } }
                    Composer(writing, Modifier.onSizeChanged { high = it.height }, focus = unused, stopping, speech, attach, inline.lasting) { out ->
                        val edited = out.edited; val text = out.text
                        if (edited == null) {
                            // So that they are there at once, until the large ones are read.
                            for (one in writing.picked) one.preview?.let { small -> one.parcel?.let { core.photos.small(it.first ?: it.file, small) } }
                            // The words come first, as on the iPhone. On a full phone all of it stays where it is, and whoever wrote it hears about it.
                            try { account.send(chat, text, out.reply, out.parcels, out.mentions, out.silent, out.forward?.let { Account.From(it.from, it.ids) }) } catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { inline.lasting.launch { /* The page can be gone by now, and it left these words out of the draft. */ yield(); inline.drafts.set(chat, writing.draft(), writing.names()); core.notices.show(words[if (trouble is ConnectionLost) R.string.no_connection else R.string.refused]) }; throw trouble }
                            // It is on its way, so it isn't a draft any more, also when Android ends the app right now.
                            // A voice message goes alone, and leaves what else is there.
                            if (out.parcels.none { it.media.voice != null }) { inline.drafts.set(chat, ""); inline.drafts.files(chat, emptyList()) }
                        }
                        else inline.act { try { edit(chat, edited.id, text, Source.kept(edited, text)) } catch (failed: CallFailed) { withContext(Dispatchers.Main) { writing.again(edited, text) }; throw failed } }
                    }
                }
            },
        ) { bar ->
            val room = remember(bar, below, density) { object : PaddingValues {
                override fun calculateTopPadding(): Dp = bar.calculateTopPadding() + above
                override fun calculateBottomPadding(): Dp = with(density) { (high + below.getBottom(density)).toDp() } + 6.dp
                override fun calculateLeftPadding(layoutDirection: LayoutDirection) = 0.dp
                override fun calculateRightPadding(layoutDirection: LayoutDirection) = 0.dp
            } }
            Timeline(rows, room, list, actions, live = live)
            if (blank && long) Box(Modifier.fillMaxSize(), Alignment.Center) { if (link == Link.Waiting) Text(words[R.string.offline], color = Inline.colors.quiet) else Spinner(size = 26.dp, color = Inline.colors.quiet) }
            if (pinned.isNotEmpty()) PinnedBar(account, chat, pinned, words, Modifier.padding(top = bar.calculateTopPadding()), { inline.act { pinMessage(chat, it, false) } }, { inline.act { unpinAll(chat) } }) { scope.launch { go(it) } }
        }
        lifted?.let { now ->
            val of = message(now.row)
            MessageMenu(now, choices(now.row, of, listed, writing, core, deeds, account, scope, context, words, now.row.id in pinned, leads, { doomed = listOf(it) }, { selecting = now.row to it }, { list.picked = setOf(it.key) }, { answers = of }, { ack(now.row) }, way) { about -> scope.launch { inline.soon { way.go(Place.Chat(thread(chat, about))) } } }, { emoji = now.row.id }, { emoji, on -> inline.act { react(chat, now.row.id, emoji, on) } }) { list.release(); lifted = null }
        }
        answers?.let { of -> Reactions(of, inline, { person -> scope.launch { inline.soon { way.go(Place.Chat(direct(person))) } } }) { answers = null } }
        emoji?.let { id -> EmojiSheet(core, { sign -> inline.act { react(chat, id, sign, true) } }) { emoji = null } }
        deeds.viewed?.let { (all, at) -> Viewer(core, deeds, all, at) { deeds.viewed = null } }
        selecting?.let { (row, text) -> SelectText(text, if (row.id > 0) { part -> selecting = null; message(row)?.let { writing.quote(it, part) } } else null) { selecting = null } }
        deeds.filling?.let { (row, id) ->
            // It can be gone or closed by now, and then so is the sheet.
            val about = page.value?.message(row); val form = about?.let { deeds.form(it, id) }; if (form == null) LaunchedEffect(Unit) { deeds.closed(row, id) }
            else FormSheet(about, form, remember(row.key, id) { deeds.filled(row, id) }, deeds.waits(row, id), deeds.answered(row, about, form), { deeds.answer(row, about, form, it) }) { deeds.filling = null }
        }
    }
    deeds.asking?.let { (row, action) -> Question(action.confirm?.title?.ifBlank { null } ?: action.text, action.confirm?.text?.ifBlank { null }, action.confirm?.confirm_text?.ifBlank { null } ?: action.text, words[R.string.cancel], danger = action.style == MessageAction.Style.STYLE_DESTRUCTIVE, onNo = { deeds.asking = null }) { deeds.press(row, action) } }
    deeds.alert?.let { alert -> Question(alert.title?.ifBlank { null }, alert.text, words[R.string.ok], null, danger = false, onNo = { deeds.alert = null }) { deeds.alert = null } }
    doomed?.let { rows -> Question(if (rows.size == 1) words[R.string.delete_message] else words.count(R.plurals.delete_messages, rows.size), words[if (rows.size == 1) R.string.delete_message_under else R.string.delete_messages_under], words[R.string.delete], words[R.string.cancel], onNo = { doomed = null }) { doomed = null; list.picked = null; inline.act { delete(chat, rows.flatMapTo(HashSet()) { it.ids }) } } }
}

@Composable
private fun RowScope.ChatBar(core: Core, inline: Core.State.SignedIn, chat: Long, listed: Listed?, link: Link, way: Way, back: () -> Unit) {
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
        val context = LocalContext.current; val scope = rememberCoroutineScope(); val sessions by account.sessions.collectAsStateWithLifecycle()
        // An agent is in it: the one it is with, one that worked here, or one among its members.
        val agent = remember(more, listed?.person, sessions) { listed?.person?.bot == true || sessions[chat].orEmpty().isNotEmpty() || account.members(chat).orEmpty().any { it.person.bot == true } }
        if (listed != null) Menu(more, { more = false }, listOfNotNull(
            Choice(words[R.string.info], Icons.Info) { way.go(Place.Info(chat)) },
            Choice(words[R.string.search], Icons.Search) { way.go(Place.Find(chat)) },
            Choice(words[R.string.shelf], Icons.Photo) { way.go(Place.Shelf(chat)) },
            listed.chat.parent_message_id?.let { message -> listed.chat.parent_chat_id?.let { parent -> Choice(words[R.string.show_in_chat], Icons.Chats) { way.go(Place.Chat(parent, message)) } } },
            if (listed.person != null && listed.person?.bot != true) Choice(words[R.string.nudge], Icons.Smile) { inline.act { nudge(chat) } } else null,
            if (agent) Choice(words[R.string.agent_settings], Icons.Settings) { way.go(Place.Agent(chat)) } else null,
            if (listed.person == null) Choice(words[R.string.copy_link], Icons.Link) { copy(context, Deeds.link(chat)); if (android.os.Build.VERSION.SDK_INT < 33) scope.launch { core.notices.show(words[R.string.copied]) } } else null,
            Choice(words[if (listed.muted) R.string.unmute else R.string.mute], if (listed.muted) Icons.Bell else Icons.Mute, apart = true) { inline.act { mute(chat, !listed.muted) } },
            Choice(words[if (listed.pinned) R.string.unpin else R.string.pin], if (listed.pinned) Icons.Unpin else Icons.Pin) { inline.act { pin(chat, !listed.pinned) } },
            if (listed.person == null) listed.dialog.follow_mode.let { it == DialogFollowMode.FOLLOWING }.let { following -> Choice(words[if (following) R.string.unfollow else R.string.follow], Icons.Follow) { inline.act { follow(chat, !following) } } } else null,
            if (listed.open) Choice(words[R.string.close], Icons.Close, apart = true) { way.back(); inline.act(R.string.closed, { open(chat, true); if (listed.pinned) pin(chat, true) }) { open(chat, false) } } else Choice(words[R.string.keep_open], Icons.Open, apart = true) { inline.act { open(chat, true) } },
            if (listed.archived) Choice(words[R.string.unarchive], Icons.Archive) { inline.act { archive(chat, false) } } else Choice(words[R.string.archive], Icons.Archive) { way.back(); inline.act(R.string.archived, { archive(chat, false) }) { archive(chat, true) } },
        ))
    }
}

/** What stands under the name, and whether it is about this very moment. */
@Composable
private fun under(inline: Core.State.SignedIn, chat: Long, listed: Listed, link: Link, words: Words): Pair<String, Boolean>? {
    // Only what is about this chat: what others write elsewhere is no reason to put the bar together anew.
    val account = inline.account; val here by remember(chat) { account.doing.map { it[chat].orEmpty() }.distinctUntilChanged() }.collectAsStateWithLifecycle(emptyList()); val present by remember(listed.person?.id) { account.present.map { it[listed.person?.id] }.distinctUntilChanged() }.collectAsStateWithLifecycle(null)
    var names by remember { mutableStateOf(emptyMap<Long, User>()) }
    LaunchedEffect(here) { val new = here.mapTo(HashSet()) { it.person } - names.keys; if (new.isNotEmpty() && listed.person == null) names = names + account.users(new) }
    if (link == Link.Waiting) return words[R.string.offline] to false
    if (link == Link.Connecting) return words[R.string.connecting] to false
    val states by remember(chat) { account.sessions.map { all -> all[chat].orEmpty().mapNotNull { it.state?.run_state } }.distinctUntilChanged() }.collectAsStateWithLifecycle(emptyList())
    if (AgentRunState.AGENT_RUN_STATE_STOPPING in states) return words[R.string.stopping] to true
    if (AgentRunState.AGENT_RUN_STATE_WORKING in states) return words[R.string.working] to true
    if (AgentRunState.AGENT_RUN_STATE_WAITING in states) return words[R.string.waits_for_you] to true
    if (here.isNotEmpty() && here.all { it.action == ComposeAction.WORKING }) return (if (listed.person == null && here.size == 1) names[here[0].person]?.let { words.with(R.string.is_working, it.first_name?.trim()?.ifEmpty { null } ?: words.name(it)) } else null).let { it ?: words[R.string.working] } to true
    if (here.isNotEmpty() && here.all { it.action == ComposeAction.RECORDING_VOICE }) return (if (listed.person == null && here.size == 1) names[here[0].person]?.let { words.with(R.string.is_recording, it.first_name?.trim()?.ifEmpty { null } ?: words.name(it)) } else null).let { it ?: words[R.string.recording] } to true
    if (here.isNotEmpty()) return (if (listed.person != null) words[R.string.typing] else if (here.size == 1) names[here[0].person]?.let { words.with(R.string.is_typing, it.first_name?.trim()?.ifEmpty { null } ?: words.name(it)) } ?: words[R.string.typing] else words.count(R.plurals.are_typing, here.size)) to true
    // Where it belongs: a thread under a message to that chat, and any other to its space.
    val place by remember(listed.chat.parent_chat_id, listed.chat.space_id) { inline.lists.shown.map { shown -> listed.chat.parent_chat_id?.let { parent -> shown.lines.find { it.id == parent }?.title } ?: shown.spaces.find { it.id == listed.chat.space_id }?.name }.distinctUntilChanged() }.collectAsStateWithLifecycle(null)
    val person = listed.person ?: return place?.let { it to false }
    if (person.bot == true) return null
    return presence(present ?: person.status, words)?.let { it to false }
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

/** Goes to what is meant for the person and unread, one after the other. Held, it takes all of it as read. */
@Composable
private fun Meaning(icon: Icons, count: Int, label: String, all: String, onAll: () -> Unit, onTap: () -> Unit) {
    var menu by remember { mutableStateOf(false) }; val from = TransformOrigin(0.5f, 1f)
    AnimatedVisibility(count > 0, Modifier.padding(end = 14.dp, bottom = 8.dp), enter = fadeIn(spring(1f, 900f)) + scaleIn(spring(0.8f, 600f), 0.5f, from), exit = fadeOut(spring(1f, 1400f)) + scaleOut(spring(1f, 1400f), 0.6f, from)) {
        Box(contentAlignment = Alignment.TopCenter) { RoundButton(icon, label, size = 42.dp, iconSize = 20.dp, onLong = { menu = true }, onTap = onTap); if (count > 0) Badge(count, Modifier.offset(y = (-7).dp)); Menu(menu, { menu = false }, listOf(Choice(all, Icons.Check, onTap = onAll))) }
    }
}

/** What can be done with several messages at once, where the field for writing is otherwise. */
@Composable
private fun PickedBar(page: Page?, picked: Set<Long>, words: Words, modifier: Modifier, leads: Boolean, onCopy: (List<MessageRow>) -> Unit, onForward: (List<MessageRow>) -> Unit, onDelete: (List<MessageRow>) -> Unit) {
    // The oldest first, as they are read.
    val rows = remember(page, picked) { page?.rows.orEmpty().filter { it.key in picked && it.id > 0 }.asReversed() }
    Row(modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).floating(Shapes.field), Arrangement.SpaceEvenly, Alignment.CenterVertically) {
        @Composable fun one(icon: Icons, title: String, on: Boolean, color: Color = Inline.colors.text, onTap: () -> Unit) = Column(Modifier.weight(1f).defaultMinSize(minHeight = 52.dp).tap(Shapes.field, enabled = on, onTap = onTap).padding(vertical = 6.dp), Arrangement.spacedBy(1.dp, Alignment.CenterVertically), Alignment.CenterHorizontally) {
            Icon(icon, null, size = 21.dp, color = if (on) color else Inline.colors.faint); Text(title, style = Type.tiny, color = if (on) color else Inline.colors.faint, lines = 1)
        }
        one(Icons.Copy, words[R.string.copy], rows.any { page?.message(it)?.message.isNullOrBlank().not() }) { onCopy(rows) }
        // The server forwards all of them or none, and never the card of a thread.
        one(Icons.Forward, words[R.string.forward], rows.isNotEmpty() && rows.none { page?.message(it)?.subthread != null }) { onForward(rows) }
        one(Icons.Trash, words[R.string.delete], rows.isNotEmpty() && (leads || rows.all { it.out }), Inline.colors.danger) { onDelete(rows) }
    }
}

/** What can be done with a message. */
private fun choices(
    row: MessageRow, message: Message?, chat: Listed?, writing: Writing, core: Core, deeds: Deeds, account: Account, scope: CoroutineScope, context: Context, words: Words, pinned: Boolean, leads: Boolean, delete: (MessageRow) -> Unit, select: (String) -> Unit, pick: (MessageRow) -> Unit, answers: () -> Unit, ack: () -> Unit, way: Way, thread: (Message) -> Unit,
): List<Choice> = buildList {
    val text = message?.message?.takeIf { it.isNotBlank() }; val lines = row.keys()
    val copy = text?.let { Choice(words[R.string.copy], Icons.Copy) { copy(context, it) } }
    when (row.state) {
        MessageRow.State.Failed -> { add(Choice(words[R.string.try_again], Icons.Retry) { scope.launch { quietly { lines.forEach { account.retry(it) } } } }); copy?.let(::add); add(Choice(words[R.string.delete], Icons.Trash, danger = true, apart = true) { scope.launch { quietly { lines.forEach { account.discard(it) } } } }) }
        MessageRow.State.Sending -> { copy?.let(::add); add(Choice(words[R.string.dont_send], Icons.Close, danger = true) { scope.launch { quietly { lines.forEach { account.discard(it) } } } }) }
        else -> if (message != null) {
            // The one that a thread is about is in another chat, so there is less to be done with it here.
            val here = row.id > 0
            if (here) add(Choice(words[R.string.reply], Icons.Reply) { writing.reply(message) })
            if (here) add(Choice(words[if (row.acks?.mine == true) R.string.unack else R.string.ack], Icons.Check, onTap = ack))
            if (here && chat?.chat?.parent_message_id == null) add(Choice(words[R.string.reply_in_thread], Icons.Thread) { thread(message) })
            if (here && message.subthread == null) add(Choice(words[R.string.forward], Icons.Forward) { core.handed = Handed(forward = Forward(chat?.id ?: message.chat_id, row.ids, words.preview(message))); way.go(Place.Pick) })
            if (message.fwd_from?.from_peer_id != null) add(Choice(words[R.string.show_original], Icons.Next) { deeds.original(message) })
            copy?.let(::add)
            text?.let { add(Choice(words[R.string.select_text], Icons.Select) { select(it) }) }
            message.links().firstOrNull()?.let { add(Choice(words[R.string.copy_link], Icons.Link) { copy(context, it) }) }
            val file = row.files.singleOrNull()?.let { deeds.thing(it.key) }; val picture = row.pictures.singleOrNull()?.takeIf { !it.sticker }
            if (picture != null) { add(Choice(words[R.string.save_to_phone], Icons.Save) { deeds.save(picture) }); add(Choice(words[R.string.share], Icons.Share) { deeds.share(picture) }) }
            else if (row.pictures.size > 1) add(Choice(words[R.string.save_to_phone], Icons.Save) { deeds.save(row.pictures) })
            else if (file != null) {
                if (file.kind == Thing.Kind.Voice) { val next = when (core.sound.speed) { 1f -> 1.5f; 1.5f -> 2f; else -> 1f }; add(Choice(words.with(R.string.speed, "%s".format(words.locale, if (next % 1 == 0f) "${next.toInt()}" else "$next")), Icons.Speed) { core.sound.speed(next) }) }
                add(Choice(words[R.string.save_to_phone], Icons.Save) { deeds.save(file) }); add(Choice(words[R.string.share], Icons.Share) { deeds.share(file) })
            }
            if (here) add(Choice(words[if (pinned) R.string.unpin_message else R.string.pin_message], if (pinned) Icons.Unpin else Icons.Pin) { deeds.pin(row.id, !pinned) })
            if (here && row.out && text != null && message.fwd_from == null) add(Choice(words[R.string.edit], Icons.Edit) { writing.edit(message) })
            if (here && row.acks != null) add(Choice(row.acks!!.text, Icons.People) { answers() }) else if (here && row.reactions.isNotEmpty()) add(Choice(words[R.string.reactions], Icons.Heart) { answers() })
            if (here) add(Choice(words[R.string.pick], Icons.Pick) { pick(row) })
            if (here && (row.out || leads)) add(Choice(words[R.string.delete], Icons.Trash, danger = true, apart = true) { delete(row) })
        }
    }
}

/** The messages that are pinned in the chat, one at a time, the newest first. A tap goes to it, and the next tap to the one before. */
@Composable
private fun PinnedBar(account: Account, chat: Long, ids: List<Long>, words: Words, modifier: Modifier, unpin: (Long) -> Unit, unpinAll: () -> Unit, onGo: (Long) -> Unit) {
    var menu by remember { mutableStateOf(false) }; val all = ids.sortedDescending(); var at by remember(all) { mutableIntStateOf(0) }; val id = all[at.coerceIn(all.indices)]; val colors = Inline.colors
    // One that isn't on the phone is asked for, and comes with the next tick of these.
    val messages by produceState(emptyMap<Long, Message?>(), chat, all) { combine(account.people, account.lines(chat, 1)) { _, _ -> }.conflate().collect { quietly { value = account.quoted(chat, all.toSet()) } } }
    Row(modifier.padding(horizontal = 12.dp).fillMaxWidth().heightIn(min = PINNED).floating(RoundedCornerShape(16.dp)).tap(RoundedCornerShape(16.dp), label = words[R.string.open], onLong = { menu = true }) { onGo(id); at = (at + 1) % all.size }.padding(start = 14.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Icon(Icons.Pin, null, size = 18.dp, color = colors.accent)
        Column(Modifier.weight(1f)) {
            Text(words[R.string.pinned_message] + if (all.size > 1) "  ${at + 1}/${all.size}" else "", style = Type.tiny, color = colors.accent, lines = 1)
            Text(if (id in messages) messages[id]?.let { words.preview(it) } ?: words[R.string.deleted_message] else "", style = Type.small, lines = 1)
        }
        Box {
            Box(Modifier.size(PINNED).tap(CircleShape) { if (all.size > 1) menu = true else unpin(id) }.semantics { contentDescription = words[R.string.unpin_message] }, Alignment.Center) { Icon(Icons.Close, null, size = 16.dp, color = colors.quiet) }
            Menu(menu, { menu = false }, listOfNotNull(Choice(words[R.string.unpin_message], Icons.Unpin) { unpin(id) }, if (all.size > 1) Choice(words[R.string.unpin_all], Icons.Trash, danger = true) { unpinAll() } else null))
        }
    }
}

/** Those who can be mentioned with what is written after the @: people of the thread, then others that can be brought in. */
@Composable
private fun mentions(account: Account, chat: Long, listed: Listed?, writing: Writing): List<Mentioned> {
    // Only what this says matters, and not every letter.
    val asked by remember(writing) { derivedStateOf { writing.mentioning } }; var all by remember(chat) { mutableStateOf(emptyList<Mentioned>()) }
    LaunchedEffect(asked, listed == null, listed?.person == null) {
        // Between two people everything is said to the other one.
        val asked = asked; if (asked == null || listed == null || listed.person != null) { all = emptyList(); return@LaunchedEffect }
        val everyone = listed.chat.is_public == true && listed.chat.parent_chat_id == null; val me = account.self.filterNotNull().first().id; var inside = account.members(chat)
        fun fits(user: User) = user.id != me && user.fullName().isNotEmpty() && (user.username.orEmpty().startsWith(asked, ignoreCase = true) || user.fullName().split(' ').any { it.startsWith(asked, ignoreCase = true) })
        fun show(others: List<User>) { val here = inside.orEmpty().map { it.person }; val names = here.mapTo(HashSet()) { it.id }; all = (here.filter(::fits).map { Mentioned(it, true) } + others.filter { it.id !in names && fits(it) }.distinctBy { it.id }.map { Mentioned(it, everyone) }).take(12) }
        val known = account.chats.first().mapNotNull { it.person }; show(known)
        if (inside == null) { quietly { inside = account.askMembers(chat) }; show(known) }
        if (asked.isNotEmpty()) { delay(250); quietly { val found = account.people(asked); show(known + found) } }
    }
    return all
}

/** What the bots of the chat can be told with what is written after a /. They are asked for when the chat is opened, so that they are there at once. */
@Composable
private fun commands(account: Account, chat: Long, listed: Listed?, writing: Writing, link: Link): List<Command> {
    val asked by remember(writing) { derivedStateOf { writing.commanding } }; val all by remember(chat) { account.commands.map { it[chat].orEmpty() }.distinctUntilChanged() }.collectAsStateWithLifecycle(emptyList()); val words = LocalWords.current
    // Between two people there is none. In a thread one is asked for when someone wants it.
    val wanted = listed != null && (listed.person?.bot == true || listed.person == null && asked != null); LaunchedEffect(chat, wanted, link) { if (wanted && link == Link.Online) quietly { account.askCommands(chat) } }
    val query = asked ?: return emptyList(); val twice = remember(all) { all.flatMap { bot -> bot.commands.map { it.command.lowercase() }.distinct() }.groupingBy { it }.eachCount() }
    return all.flatMap { bot -> bot.commands.sortedBy { it.sort_order ?: Int.MAX_VALUE }.filter { it.command.startsWith(query, ignoreCase = true) }.map { one ->
        val whose = bot.bot?.username?.ifBlank { null }?.takeIf { (twice[one.command.lowercase()] ?: 0) > 1 }
        Command("/${one.command}" + whose?.let { "@$it" }.orEmpty(), one.args_hint?.trim()?.ifEmpty { null }, listOfNotNull(one.description.trim().ifEmpty { null }, if (all.size > 1) words.name(bot.bot) else null).joinToString(" · "))
    } }.take(40)
}

/** What the plus beside the field offers. None of it needs a permission: the phone's own apps do the picking. */
@Composable
private fun attachments(core: Core, words: Words, pick: (Uri, Picked.How) -> Unit): () -> List<Choice> {
    val context = LocalContext.current; var camera by rememberSaveable { mutableStateOf<String?>(null) }; val scope = rememberCoroutineScope()
    val photos = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(TOGETHER)) { all -> all.forEach { pick(it, Picked.How.Look) } }
    val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { all -> all.take(TOGETHER).forEach { pick(it, Picked.How.File) }; if (all.size > TOGETHER) scope.launch { core.notices.show(words.count(R.plurals.at_once, TOGETHER)) } }
    val photo = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken -> val from = camera; camera = null; if (taken && from != null) pick(Uri.parse(from), Picked.How.Camera) }
    fun open(launch: () -> Unit) { try { launch() } catch (_: ActivityNotFoundException) { scope.launch { core.notices.show(words[R.string.no_app]) } } }
    val copied = remember { context.getSystemService(android.content.ClipboardManager::class.java) }; val take by rememberUpdatedState(pick)
    return remember(words) { { listOfNotNull(
        Choice(words[R.string.photos_videos], Icons.Photo) { open { photos.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) } },
        Choice(words[R.string.camera], Icons.Camera) { open { val to = FileProvider.getUriForFile(context, "${context.packageName}.files", core.attach.camera()); camera = "$to"; photo.launch(to) } },
        Choice(words[R.string.files], Icons.File) { open { files.launch(arrayOf("*/*")) } },
        // What was copied is looked at only when someone wants it: Android tells them that it was.
        if (copied.primaryClipDescription?.hasMimeType("image/*") != true) null else Choice(words[R.string.paste_picture], Icons.Copy) { copied.primaryClip?.let { clip -> (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }.take(TOGETHER).forEach { take(it, Picked.How.Look) } } },
    ) } }
}

/** The words of a message by themselves, to take a part of them. */
@Composable
private fun SelectText(text: String, /** Answers what is selected. */ onQuote: ((String) -> Unit)?, onClose: () -> Unit) {
    val words = LocalWords.current; BackHandler(onBack = onClose); WithoutKeyboard(); var value by remember { mutableStateOf(TextFieldValue(text)) }; val part = text.substring(value.selection.min, value.selection.max)
    Box(Modifier.fillMaxSize().background(Inline.colors.background)) {
        // A field that nobody can write in: it says what is selected.
        BasicTextField(value, { value = it }, Modifier.fillMaxSize().verticalScroll(rememberScrollState()).safeDrawingPadding().padding(horizontal = 20.dp).padding(top = 68.dp, bottom = 24.dp), readOnly = true, textStyle = Type.body.copy(color = Inline.colors.text))
        RoundButton(Icons.Close, words[R.string.close], Modifier.safeDrawingPadding().padding(12.dp), onTap = onClose)
        // At the bottom: Android's own bar, with which one copies, comes above the text.
        if (part.isNotBlank() && onQuote != null) Box(Modifier.align(Alignment.BottomCenter).safeDrawingPadding().padding(16.dp).floating()) { TextButton(words[R.string.quote]) { onQuote(part) } }
    }
}

fun copy(context: Context, text: String) = context.getSystemService(android.content.ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(null, text))

/** Only web pages and mails: whoever wrote the message picked the address. False: nothing opened. */
fun open(context: Context, address: String): Boolean {
    if (listOf("https://", "http://", "mailto:").none { address.startsWith(it, ignoreCase = true) }) return false
    return try { context.startActivity(Intent(if (address.startsWith("mailto:", ignoreCase = true)) Intent.ACTION_SENDTO else Intent.ACTION_VIEW, Uri.parse(address).normalizeScheme())); true } catch (_: ActivityNotFoundException) { false }
}

/** Waits some seconds for a connection. False: it says so now, and goes on by itself when there is one. */
suspend fun Account.online(): Boolean = withTimeoutOrNull(4_000) { link.first { it == Link.Online } } != null

/** For what needs no answer on screen: it is done again when the reason for it comes up again. */
suspend fun quietly(work: suspend () -> Unit): Boolean = try { work(); true } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { false }

private val PINNED = 48.dp
/** What an agent does that can be ended. */
private val BUSY = setOf(AgentRunState.AGENT_RUN_STATE_WORKING, AgentRunState.AGENT_RUN_STATE_WAITING, AgentRunState.AGENT_RUN_STATE_STOPPING)
/** Messages that are picked at once. The server takes that many to be forwarded. */
private const val MOST_PICKED = 100
/** Photos or files that are picked at once. */
private const val TOGETHER = 10
private const val PAGE = 60
private const val FEW = 30
private const val MOST_NEW = 400
