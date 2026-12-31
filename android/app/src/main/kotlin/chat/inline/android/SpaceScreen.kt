package chat.inline.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.engine.Link
import chat.inline.protocol.Member.Role
import chat.inline.ui.Avatar
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.Choice
import chat.inline.ui.Face
import chat.inline.ui.FaceRow
import chat.inline.ui.FormField
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.MainButton
import chat.inline.ui.Menu
import chat.inline.ui.Question
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.Spinner
import chat.inline.ui.SwitchRow
import chat.inline.ui.Text
import chat.inline.ui.TitleBar
import chat.inline.ui.Type
import java.time.LocalDate
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** What a space is, who is in it, and the way out. */
@Composable
fun SpaceScreen(inline: Core.State.SignedIn, space: Long, way: Way) {
    val words = LocalWords.current; val context = LocalContext.current; val account = inline.account; val scope = rememberCoroutineScope()
    val shown by inline.lists.shown.collectAsStateWithLifecycle(); val me by account.self.collectAsStateWithLifecycle(null); val link by account.link.collectAsStateWithLifecycle(); val one = shown.spaces.find { it.id == space }
    var mates by remember(space) { mutableStateOf<List<Account.Mate>?>(null) }; var failed by remember { mutableStateOf(false) }; var more by remember { mutableStateOf(false) }; var going by remember { mutableStateOf(false) }
    // It is asked for each time someone looks: nobody says it when it changes.
    LaunchedEffect(space, link, one == null) { if (one != null && link == Link.Online) failed = !quietly { mates = account.mates(space) } }
    LaunchedEffect(shown.known, one == null) { if (shown.known && one == null) way.back() }
    val role = mates?.find { it.person.id == me?.id }?.role; val maker = one?.creator == true; val leads = role == Role.OWNER || role == Role.ADMIN
    // The server tells only those who look after it whether there is a link into it.
    var known by remember(space) { mutableStateOf(false) }; var invitation by remember(space) { mutableStateOf<Account.Invitation?>(null) }
    LaunchedEffect(space, leads, link) { if (leads && link == Link.Online) quietly { invitation = account.invitation(space); known = true } }
    Screen(background = Inline.colors.ground, bar = { TitleBar("", words[R.string.back], way::back) {
        if (one != null) Box { RoundButton(Icons.More, words[R.string.more]) { more = true }; Menu(more, { more = false }, listOf(Choice(words[if (maker) R.string.delete_space else R.string.leave_space], if (maker) Icons.Trash else Icons.Leave, danger = true) { going = true })) }
    } }) { room ->
        if (one != null) LazyColumn(Modifier.fillMaxSize(), contentPadding = room, horizontalAlignment = Alignment.CenterHorizontally) {
            item { Column(Modifier.padding(bottom = 18.dp), Arrangement.spacedBy(3.dp), Alignment.CenterHorizontally) {
                Avatar(one.face(), 92.dp, Modifier.padding(top = 4.dp, bottom = 12.dp)); Text(one.name, Modifier.padding(horizontal = 24.dp).semantics { heading() }, Type.title.copy(fontSize = 22.sp), align = TextAlign.Center, lines = 3)
                Text(listOfNotNull(one.handle?.ifBlank { null }?.takeIf { one.is_public == true }?.let { "@$it" }, mates?.let { words.count(R.plurals.members, it.size) }).joinToString(" · ").ifEmpty { words[R.string.space] }, style = Type.small, color = Inline.colors.quiet)
            } }
            // Into one that isn't public, only those who look after it can invite.
            val address = invitation
            if (one.is_public == true || leads) item { Card(Modifier.padding(bottom = 18.dp)) {
                CardRow(words[R.string.invite_people], icon = { Icon(Icons.Plus, null, color = Inline.colors.accent) }, color = Inline.colors.accent, last = !(leads && known), onTap = { way.go(Place.Invite(space)) })
                if (leads && known) SwitchRow(words[R.string.invite_link], address != null, icon = { Icon(Icons.Link, null, color = Inline.colors.accent) }, under = address?.until?.let { words.with(R.string.invite_link_until, words.times.day(words.times.date(it), LocalDate.now())) } ?: words[R.string.invite_link_under], last = address == null, lines = 2) { on -> inline.act { invitation = invitation(space, on) } }
                if (address != null) CardRow(words[R.string.copy_link], icon = { Icon(Icons.Copy, null, color = Inline.colors.accent) }, last = true, onTap = { copy(context, address.address); if (android.os.Build.VERSION.SDK_INT < 33) inline.act { inline.core.notices.show(words[R.string.copied]) } })
            } }
            val all = mates
            if (all == null) item { Box(Modifier.fillMaxWidth().padding(18.dp), Alignment.Center) { if (failed || link != Link.Online) Text(words[R.string.no_connection], style = Type.small, color = Inline.colors.quiet) else Spinner(color = Inline.colors.quiet) } }
            else itemsIndexed(all, key = { _, it -> it.person.id }) { i, mate ->
                val person = mate.person; val self = person.id == me?.id
                FaceRow(person.face(), if (self) words.with(R.string.name_you, words.name(person)) else words.name(person), under = person.username?.ifBlank { null }?.let { "@$it" }, line = i < all.size - 1, onTap = if (self) null else { { scope.launch { inline.soon { way.go(Place.Chat(direct(person.id))) } } } }) {
                    if (mate.leads) Text(words[if (mate.role == Role.OWNER) R.string.owner else R.string.admin], style = Type.small, color = Inline.colors.quiet, lines = 1)
                }
            }
        }
    }
    if (going && one != null) Question(words.with(if (maker) R.string.delete_space_question else R.string.leave_space_question, one.name), words[if (maker) R.string.delete_space_under else R.string.leave_space_under], words[if (maker) R.string.delete else R.string.leave], words[R.string.cancel], onNo = { going = false }) {
        going = false
        // The server keeps the last owner in, so the page stays until it said yes.
        inline.lasting.launch { inline.soon { if (maker) deleteSpace(space) else leaveSpace(space); if (inline.lists.space.value == space) inline.lists.space.value = null; way.home() } }
    }
}

/** Gives a new space its name. The rest comes later. */
@Composable
fun NewSpaceScreen(inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); var name by rememberSaveable { mutableStateOf("") }; var busy by remember { mutableStateOf(false) }
    fun make() { val title = name.trim(); if (title.isEmpty() || busy) return; busy = true; scope.launch { try { inline.soon { val made = createSpace(title); inline.lists.space.value = made.id; way.home(); way.go(Place.Invite(made.id)) } } finally { busy = false } } }
    // Nothing else can be done here first. Not again when the page is turned, with the name in it.
    val focuser = remember { FocusRequester() }; LaunchedEffect(Unit) { if (name.isEmpty()) focuser.requestFocus() }
    Screen(background = Inline.colors.ground, bar = { TitleBar(words[R.string.new_space], words[R.string.back], way::back) }) { room ->
        Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(room).padding(horizontal = 16.dp), Arrangement.spacedBy(16.dp), Alignment.CenterHorizontally) {
            Avatar(Face.space(name.trim().ifEmpty { " " }, null), 92.dp, Modifier.padding(top = 4.dp))
            FormField(name, { name = it.take(100) }, words[R.string.space_name], Modifier.focusRequester(focuser), keyboard = KeyboardOptions(KeyboardCapitalization.Words, imeAction = ImeAction.Done), onDone = { make() })
            Text(words[R.string.new_space_under], style = Type.small, color = Inline.colors.quiet, align = TextAlign.Center)
            MainButton(words[R.string.create], Modifier.fillMaxWidth(), enabled = name.isNotBlank(), busy = busy) { make() }
        }
    }
}

/** What people are brought into: a thread or a space. */
sealed interface Into {
    /** Who is in it, as far as it is known without asking. */
    fun here(account: Account): List<chat.inline.protocol.User>
    suspend fun ask(account: Account): Set<Long>
    suspend fun add(account: Account, person: Long)
    /** Someone who isn't on Inline yet. */
    suspend fun invite(account: Account, mail: String)

    data class Thread(val id: Long) : Into {
        override fun here(account: Account) = account.members(id).orEmpty().map { it.person }
        override suspend fun ask(account: Account) = account.askMembers(id).mapTo(HashSet()) { it.person.id }
        override suspend fun add(account: Account, person: Long) = account.add(id, person)
        override suspend fun invite(account: Account, mail: String) { val new = account.chat(account.invite(mail)).first { it != null }?.person; if (new != null) account.add(id, new.id) }
    }
    data class Space(val id: Long) : Into {
        override fun here(account: Account) = emptyList<chat.inline.protocol.User>()
        override suspend fun ask(account: Account) = account.mates(id).mapTo(HashSet()) { it.person.id }
        override suspend fun add(account: Account, person: Long) = account.invite(id, person = person)
        override suspend fun invite(account: Account, mail: String) = account.invite(id, email = mail)
    }
}
