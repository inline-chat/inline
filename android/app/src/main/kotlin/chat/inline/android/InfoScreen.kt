package chat.inline.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Member
import chat.inline.core.data.Listed
import chat.inline.core.engine.Link
import chat.inline.protocol.DialogFollowMode
import chat.inline.protocol.User
import chat.inline.ui.ActionTile
import chat.inline.ui.Avatar
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.Choice
import chat.inline.ui.Empty
import chat.inline.ui.Face
import chat.inline.ui.FaceRow
import chat.inline.ui.FormField
import chat.inline.ui.HideKeyboard
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.Question
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.SearchField
import chat.inline.ui.SectionTitle
import chat.inline.ui.Spinner
import chat.inline.ui.SwitchRow
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.TitleBar
import chat.inline.ui.Type
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** What a chat is, who is in it, and what can be done with all of it. */
@Composable
fun InfoScreen(inline: Core.State.SignedIn, chat: Long, way: Way) {
    val words = LocalWords.current; val account = inline.account; val listed by remember(chat) { account.chat(chat) }.collectAsStateWithLifecycle(null); val me by account.self.collectAsStateWithLifecycle(null); val link by account.link.collectAsStateWithLifecycle()
    var members by remember(chat) { mutableStateOf(account.members(chat)) }; var editing by rememberSaveable { mutableStateOf(false) }; var title by rememberSaveable { mutableStateOf("") }; var emoji by rememberSaveable { mutableStateOf("") }; var failed by remember { mutableStateOf(false) }; var hiding by remember { mutableStateOf(false) }; val context = LocalContext.current; val spaces by account.spaces.collectAsStateWithLifecycle(emptyList())
    var more by remember { mutableStateOf(false) }; var doomed by remember { mutableStateOf(false) }; var leaving by remember { mutableStateOf(false) }; var moving by remember { mutableStateOf(false) }
    val one = listed; val direct = one?.person != null
    LaunchedEffect(chat, one == null, direct, link) { if (one != null && !direct && link == Link.Online) failed = !quietly { members = account.askMembers(chat) } }
    // Its maker decides who can read a thread of a space, and whoever looks after that space.
    val space = one?.chat?.space_id; val mine = one?.chat?.created_by != null && one.chat.created_by == me?.id; val leads by produceState(false, space, link) { if (space != null && link == Link.Online) quietly { value = account.leads(space) } }
    fun save() { val name = title.trim(); val sign = emoji.trim(); if (name.isEmpty()) return; editing = false; if (name != one?.chat?.title || sign != one.chat.emoji.orEmpty()) inline.act { rename(chat, name, sign) } }
    Screen(background = Inline.colors.ground, bar = {
        if (editing) TitleBar("", words[R.string.cancel], { editing = false }, Icons.Close) { TextButton(words[R.string.save], enabled = title.isNotBlank(), onTap = { save() }) }
        else TitleBar("", words[R.string.back], way::back) {
            if (one != null && !direct) {
                TextButton(words[R.string.edit]) { title = if (one.chat.untitled == true) "" else one.chat.title; emoji = one.chat.emoji.orEmpty(); editing = true }
                Box { RoundButton(Icons.More, words[R.string.more]) { more = true }; Menu(more, { more = false }, buildList {
                    add(Choice(words[if (one.pinned) R.string.unpin else R.string.pin], if (one.pinned) Icons.Unpin else Icons.Pin) { inline.act { pin(chat, !one.pinned) } })
                    add(Choice(words[if (one.archived) R.string.unarchive else R.string.archive], Icons.Archive) { inline.act { archive(chat, !one.archived) } })
                    // Between a space and home, and never with others in it whom the space doesn't have: the server says so then.
                    if (mine && one.chat.is_public != true && one.chat.parent_message_id == null) { if (space != null) add(Choice(words[R.string.move_home], Icons.Home) { inline.act { move(chat, null) } }) else if (spaces.isNotEmpty()) add(Choice(words[R.string.move_to_space], Icons.People) { moving = true }) }
                    // One that is open to the whole space is left with the space, and whoever began a thread takes it away for all.
                    // The server lets only those out by themselves who could also take others out.
                    if (mine) add(Choice(words[R.string.delete_thread], Icons.Trash, danger = true, apart = true) { doomed = true })
                    else if (leads && one.chat.is_public != true && members?.any { it.person.id == me?.id } == true) add(Choice(words[R.string.leave_thread], Icons.Leave, danger = true, apart = true) { leaving = true })
                }) }
            }
        }
    }) { room ->
        if (one != null) Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(room).padding(bottom = 24.dp), Arrangement.spacedBy(18.dp), Alignment.CenterHorizontally) {
            Avatar(if (editing) Face.thread(emoji, title) else one.face(), 92.dp, Modifier.padding(top = 4.dp))
            if (editing) Row(Modifier.padding(horizontal = 16.dp), Arrangement.spacedBy(8.dp)) {
                FormField(emoji, { emoji = lastSign(it) }, "🙂", Modifier.width(72.dp), onDone = { save() })
                FormField(title, { title = it.take(150) }, words[R.string.thread_name], Modifier.weight(1f), keyboard = KeyboardOptions(KeyboardCapitalization.Sentences, imeAction = ImeAction.Done), onDone = { save() })
            } else {
                Column(Modifier.padding(horizontal = 24.dp), Arrangement.spacedBy(3.dp), Alignment.CenterHorizontally) {
                    Text(one.title(words), Modifier.semantics { heading() }, Type.title.copy(fontSize = 22.sp), align = TextAlign.Center, lines = 3)
                    Text(about(inline, one, members, words), style = Type.small, color = Inline.colors.quiet, align = TextAlign.Center)
                    one.chat.description?.ifBlank { null }?.let { Text(it, Modifier.padding(top = 4.dp), color = Inline.colors.text, align = TextAlign.Center) }
                }
                Tiles(inline, one, one.chat.is_public != true || mine || leads, way)
                one.person?.let { person -> val name = person.username?.ifBlank { null }; val about = person.bio?.ifBlank { null }
                    if (name != null || about != null) Card {
                        name?.let { CardRow(words[R.string.username], value = "@$it", last = about == null, onTap = { copy(context, "@$it"); if (android.os.Build.VERSION.SDK_INT < 33) inline.act { inline.core.notices.show(words[R.string.copied]) } }) }
                        about?.let { Text(it, Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 13.dp)) }
                    }
                }
                val agent = one.person?.bot == true || members.orEmpty().any { it.person.bot == true }
                Card {
                    NotifyRow(inline, one)
                    CardRow(words[R.string.find_in_chat], icon = { Icon(Icons.Search, null, color = Inline.colors.accent) }, more = true, onTap = { way.go(Place.Find(chat)) })
                    CardRow(words[R.string.shelf], icon = { Icon(Icons.Photo, null, color = Inline.colors.accent) }, more = true, last = !agent, onTap = { way.go(Place.Shelf(chat)) })
                    if (agent) CardRow(words[R.string.agent_settings], icon = { Icon(Icons.Settings, null, color = Inline.colors.accent) }, more = true, last = true, onTap = { way.go(Place.Agent(chat)) })
                }
                val home = spaces.find { it.id == space }?.name
                if (!direct && home != null && one.chat.parent_message_id == null && (mine || leads)) Card(note = words[if (one.chat.is_public == true) R.string.visible_under else R.string.hidden_under]) {
                    SwitchRow(words.with(R.string.visible_to, home), one.chat.is_public == true, icon = { Icon(Icons.Globe, null, color = Inline.colors.accent) }, last = true) { on -> if (on) inline.act { visible(chat, true) } else hiding = true }
                }
                if (!direct) Members(inline, one, members, failed || link != Link.Online, me, mine || leads, way) { gone -> members = members?.filterNot { it.person.id == gone } }
            }
        }
    }
    if (doomed) Question(words[R.string.delete_thread_question], words[R.string.delete_thread_under], words[R.string.delete], words[R.string.cancel], onNo = { doomed = false }) { doomed = false; way.home(); inline.act { delete(chat) } }
    if (leaving) Question(words[R.string.leave_thread_question], words[R.string.leave_thread_under], words[R.string.leave], words[R.string.cancel], onNo = { leaving = false }) { leaving = false; inline.lasting.launch { inline.soon { leave(chat); way.home() } } }
    if (moving) Sheet({ moving = false }) { close -> SectionTitle(words[R.string.move_to_space]); spaces.forEachIndexed { i, to -> FaceRow(to.face(), to.name, line = i < spaces.size - 1, onTap = { close(); inline.act { move(chat, to.id) } }) } }
    if (hiding) Question(words[R.string.hide_question], words[R.string.hide_question_under], words[R.string.hide_thread], words[R.string.cancel], onNo = { hiding = false }) { hiding = false; inline.act { visible(chat, false) } }
}

@Composable
private fun about(inline: Core.State.SignedIn, one: Listed, members: List<Member>?, words: Words): String {
    val spaces by inline.account.spaces.collectAsStateWithLifecycle(emptyList()); val present by inline.account.present.collectAsStateWithLifecycle()
    one.person?.let { person -> return listOfNotNull(person.username?.ifBlank { null }?.let { "@$it" }, if (person.bot == true) words[R.string.bot] else presence(present[person.id] ?: person.status, words)).joinToString(" · ") }
    val space = spaces.find { it.id == one.chat.space_id }?.name
    val kind = if (one.chat.parent_message_id != null) words[R.string.reply_thread] else if (one.chat.is_public == true && space != null) words.with(R.string.public_thread, space) else words[R.string.private_thread]
    return listOfNotNull(kind, members?.takeIf { it.isNotEmpty() && one.chat.is_public != true }?.let { words.count(R.plurals.members, it.size) }).joinToString(" · ")
}

@Composable
private fun Tiles(inline: Core.State.SignedIn, one: Listed, /** They can bring people in. */ adds: Boolean, way: Way) {
    val words = LocalWords.current; val id = one.id; val following = one.dialog.follow_mode == DialogFollowMode.FOLLOWING
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), Arrangement.spacedBy(8.dp)) {
        ActionTile(if (one.muted) Icons.Bell else Icons.Mute, words[if (one.muted) R.string.unmute else R.string.mute], Modifier.weight(1f)) { inline.act { mute(id, !one.muted) } }
        if (one.person == null) {
            ActionTile(Icons.Follow, words[if (following) R.string.unfollow else R.string.follow], Modifier.weight(1f)) { inline.act { follow(id, !following) } }
            if (adds) ActionTile(Icons.Person, words[R.string.add], Modifier.weight(1f)) { way.go(Place.Add(id)) }
        } else ActionTile(if (one.archived) Icons.Chats else Icons.Archive, words[if (one.archived) R.string.unarchive else R.string.archive], Modifier.weight(1f)) { inline.act { archive(id, !one.archived) } }
    }
}

@Composable
private fun Members(inline: Core.State.SignedIn, one: Listed, members: List<Member>?, /** They can't be had now. */ failed: Boolean, me: User?, /** Only they can take someone out. */ leads: Boolean, way: Way, onGone: (Long) -> Unit) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); val account = inline.account
    Card(title = members?.let { words.count(R.plurals.people, it.size) } ?: words[R.string.people]) {
        // Into a private thread everyone in it can bring others.
        if (leads || one.chat.is_public != true) CardRow(words[R.string.add_people], icon = { Icon(Icons.Plus, null, color = Inline.colors.accent) }, color = Inline.colors.accent, last = members.isNullOrEmpty(), onTap = { way.go(Place.Add(one.id)) })
        members?.forEachIndexed { i, member ->
            val person = member.person; val self = person.id == me?.id; var menu by remember { mutableStateOf(false) }
            Box {
                FaceRow(person.face(), if (self) words.with(R.string.name_you, words.name(person)) else words.name(person), under = person.username?.ifBlank { null }?.let { "@$it" }, size = 36.dp, line = i < members.size - 1, onLong = if (self || !leads) null else { { menu = true } }, onTap = if (self) null else { { scope.launch { inline.soon { way.go(Place.Chat(direct(person.id))) } } } })
                Menu(menu, { menu = false }, listOf(Choice(words[R.string.send_message], Icons.Chats) { scope.launch { inline.soon { way.go(Place.Chat(direct(person.id))) } } }, Choice(words[R.string.remove], Icons.Leave, danger = true, apart = true) { scope.launch { inline.act { remove(one.id, person.id); onGone(person.id) } } }))
            }
        }
        if (members == null) Box(Modifier.fillMaxWidth().padding(18.dp), Alignment.Center) { if (failed) Text(words[R.string.no_connection], style = Type.small, color = Inline.colors.quiet) else Spinner(color = Inline.colors.quiet) }
    }
}

/** Of what was typed, the emoji that came last. */
private fun lastSign(text: String): String { val signs = java.text.BreakIterator.getCharacterInstance().apply { setText(text) }; val end = signs.last(); val start = signs.previous(); return if (start < 0) "" else text.substring(start, end).trim() }

/** Looks for people to bring into a chat. */
@Composable
fun AddScreen(inline: Core.State.SignedIn, into: Into, way: Way) {
    val words = LocalWords.current; val account = inline.account; var query by rememberSaveable { mutableStateOf("") }; var failed by remember { mutableStateOf(false) }; val link by account.link.collectAsStateWithLifecycle(); val scope = rememberCoroutineScope(); var inviting by remember { mutableStateOf(false) }; var found by remember { mutableStateOf<List<User>?>(null) }; var searched by remember { mutableStateOf("") }; var busy by remember { mutableStateOf(false) }
    var here by remember { mutableStateOf<Set<Long>>(into.here(account).mapTo(HashSet()) { it.id }) }; val shown by inline.lists.shown.collectAsStateWithLifecycle(); val asked = query.trim()
    // The ones the person talks to, until they look for someone.
    var known by remember { mutableStateOf(emptyList<User>()) }; LaunchedEffect(shown.ready) { known = account.chats.first().mapNotNull { it.person }.distinctBy { it.id } }
    LaunchedEffect(into, link) { if (link == Link.Online) quietly { here = here + into.ask(account) } }
    LaunchedEffect(asked, link) {
        if (asked.isEmpty()) { found = null; busy = false; failed = false; return@LaunchedEffect }
        // What was found before a connection was lost is still right.
        if (link != Link.Online && found != null && searched == asked) { busy = false; return@LaunchedEffect }
        busy = true; delay(220); var all = emptyList<User>(); val name = asked.removePrefix("@")
        failed = !account.online() || !quietly { if (name.length > 1) all = account.people(name) }
        if (failed || all.isEmpty()) all = (into.here(account) + known).distinctBy { it.id }.filter { it.fullName().contains(name, ignoreCase = true) || it.username.orEmpty().startsWith(name, ignoreCase = true) }
        found = all; searched = asked; busy = false
    }
    Screen(bar = { RoundButton(Icons.Back, words[R.string.back], onTap = way::back); SearchField(query, { query = it }, words[if (into is Into.Space) R.string.invite_people else R.string.find_people], words[R.string.clear], Modifier.weight(1f), busy, asked = 1) }) { room ->
        val people = found ?: known
        // Someone who isn't on Inline yet gets an invitation, and is in the thread from the beginning.
        if (asked.isNotEmpty() && !busy && people.isEmpty() && !failed && MAIL.matches(asked)) return@Screen Column(Modifier.fillMaxSize().padding(room)) {
            CardRow(words.with(R.string.invite_someone, asked), Modifier.padding(horizontal = 8.dp), icon = { Icon(Icons.Mail, null, color = Inline.colors.accent) }, under = words[R.string.invite_under], last = true, enabled = !inviting, onTap = { inviting = true; scope.launch { try { inline.soon { into.invite(this, asked); quietly { into.ask(this) }; way.back() } } finally { inviting = false } } }) { if (inviting) Spinner(size = 16.dp, color = Inline.colors.quiet) }
        }
        if (asked.isNotEmpty() && !busy && people.isEmpty()) return@Screen Empty(Icons.People, words[if (failed) R.string.no_connection else R.string.nobody_found], Modifier.fillMaxSize().imePadding())
        val list = rememberLazyListState(); HideKeyboard(list)
        LazyColumn(Modifier.fillMaxSize().imePadding(), list, contentPadding = room) {
            itemsIndexed(people, key = { _, it -> it.id }) { i, person ->
                val inside = person.id in here
                FaceRow(person.face(), words.name(person), under = person.username?.ifBlank { null }?.let { "@$it" }, line = i < people.size - 1, onTap = if (inside) null else { { here = here + person.id; inline.act { try { into.add(this, person.id); quietly { into.ask(this) } } catch (failed: Exception) { here = here - person.id; throw failed } } } }) {
                    if (inside) Icon(Icons.Check, words[R.string.is_in], size = 22.dp, color = Inline.colors.accent) else Icon(Icons.Plus, words[R.string.add], size = 22.dp, color = Inline.colors.quiet)
                }
            }
        }
    }
}
