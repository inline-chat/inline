package chat.inline.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.engine.Link
import chat.inline.protocol.AccountSession
import chat.inline.ui.Avatar
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.ChoiceRow
import chat.inline.ui.FaceRow
import chat.inline.ui.FormField
import chat.inline.ui.Icon
import chat.inline.ui.IconTile
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Question
import chat.inline.ui.Screen
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.Tile
import chat.inline.ui.TitleBar
import chat.inline.ui.Type
import kotlinx.coroutines.launch

/** Cards under each other, on grey. */
@Composable
private fun Cards(title: String, onBack: () -> Unit, icon: Icons = Icons.Back, action: @Composable () -> Unit = {}, content: @Composable ColumnScope.() -> Unit) {
    val words = LocalWords.current
    Screen(background = Inline.colors.ground, bar = { TitleBar(title, words[R.string.back], onBack, icon) { action() } }) { room ->
        Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(room).padding(top = 8.dp, bottom = 24.dp), Arrangement.spacedBy(22.dp), Alignment.CenterHorizontally, content)
    }
}

@Composable
fun SettingsScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val context = LocalContext.current; val me by inline.account.self.collectAsStateWithLifecycle(null); val dark by core.dark.collectAsStateWithLifecycle()
    Cards(words[R.string.settings], way::back) {
        me?.let { user -> Card { FaceRow(user.face(), words.name(user), under = user.email ?: user.username?.let { "@$it" }, size = 52.dp, onTap = { way.go(Place.Me) }) { Icon(Icons.Next, null, size = 18.dp, color = Inline.colors.faint) } } }
        Card {
            CardRow(words[R.string.look], icon = { IconTile(Icons.Look, Tile.Indigo) }, value = words[look(dark)], more = true, onTap = { way.go(Place.Look) })
            CardRow(words[R.string.devices], icon = { IconTile(Icons.Device, Tile.Blue) }, more = true, last = true, onTap = { way.go(Place.Devices) })
        }
        Card {
            CardRow(words[R.string.help], icon = { IconTile(Icons.Help, Tile.Green) }, more = true, onTap = { open(context, "https://inline.chat/docs") })
            if (parts != null) CardRow("Parts", icon = { IconTile(Icons.Parts, Tile.Purple) }, more = true, onTap = { way.go(Place.Parts) })
            CardRow(words[R.string.version], icon = { IconTile(Icons.Info, Tile.Grey) }, value = core.version, last = true)
        }
    }
}

private fun look(dark: Boolean?) = when (dark) { null -> R.string.look_phone; true -> R.string.look_dark; false -> R.string.look_light }

@Composable
fun LookScreen(core: Core, way: Way) {
    val words = LocalWords.current; val dark by core.dark.collectAsStateWithLifecycle(); val all = listOf(null, false, true)
    Cards(words[R.string.look], way::back) { Card { all.forEachIndexed { i, one -> ChoiceRow(words[look(one)], dark == one, i == all.size - 1) { core.dark(one) } } } }
}

@Composable
fun MeScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); val me by inline.account.self.collectAsStateWithLifecycle(null); var leaving by remember { mutableStateOf(false) }; var saving by remember { mutableStateOf(false) }
    val user = me; var first by rememberSaveable(user?.first_name) { mutableStateOf(user?.first_name.orEmpty()) }; var last by rememberSaveable(user?.last_name) { mutableStateOf(user?.last_name.orEmpty()) }
    val changed = user != null && first.isNotBlank() && (first.trim() != user.first_name.orEmpty() || last.trim() != user.last_name.orEmpty())
    fun save() { if (!changed || saving) return; saving = true; scope.launch { inline.act { rename(first.trim(), last.trim()) }.join(); saving = false } }
    Cards(words[R.string.account], way::back, action = { if (saving) Spinner(Modifier.padding(12.dp)) else if (changed) TextButton(words[R.string.save], onTap = { save() }) }) {
        if (user != null) {
            Avatar(user.face(), 92.dp)
            val name = KeyboardOptions(KeyboardCapitalization.Words, imeAction = ImeAction.Done)
            Column(Modifier.padding(horizontal = 16.dp), Arrangement.spacedBy(8.dp)) { FormField(first, { first = it }, words[R.string.first_name], keyboard = name, onDone = { save() }); FormField(last, { last = it }, words[R.string.last_name], keyboard = name, onDone = { save() }) }
            Card { user.email?.let { CardRow(words[R.string.email], value = it, last = user.username == null) }; user.username?.let { CardRow(words[R.string.username], value = "@$it", last = true) } }
        }
        Card { CardRow(words[R.string.sign_out], icon = { Icon(Icons.Leave, null, color = Inline.colors.danger) }, color = Inline.colors.danger, last = true, onTap = { leaving = true }) }
    }
    if (leaving) Question(words[R.string.sign_out_question], words[R.string.sign_out_under], words[R.string.sign_out], words[R.string.cancel], onNo = { leaving = false }) { leaving = false; core.leave() }
}

@Composable
fun DevicesScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val account = inline.account; var all by remember { mutableStateOf<List<AccountSession>?>(null) }; var failed by remember { mutableStateOf(false) }; var ending by remember { mutableStateOf<AccountSession?>(null) }
    // Again when the connection is back, until they are there.
    val link by account.link.collectAsStateWithLifecycle(); LaunchedEffect(link) { if (all == null && (link == Link.Online || !failed)) { failed = false; failed = !quietly { all = account.sessions() } } }
    Cards(words[R.string.devices], way::back) {
        val now = all
        if (failed) Text(words[R.string.no_connection], Modifier.padding(40.dp), color = Inline.colors.quiet, align = TextAlign.Center)
        else if (now == null) Box(Modifier.fillMaxWidth().padding(40.dp), Alignment.Center) { Spinner(color = Inline.colors.quiet) }
        else {
            val (here, others) = now.partition { it.current }
            if (here.isNotEmpty()) Card(title = words[R.string.this_phone]) { here.forEachIndexed { i, it -> Session(it, words, i == here.size - 1, null) } }
            if (others.isNotEmpty()) Card(title = words[R.string.other_devices], note = words[R.string.other_devices_under]) { others.sortedByDescending { it.last_active_at }.forEachIndexed { i, it -> Session(it, words, i == others.size - 1) { ending = it } } }
        }
    }
    ending?.let { one -> Question(words.with(R.string.end_question, name(one)), words[R.string.end_under], words[R.string.sign_out], words[R.string.cancel], onNo = { ending = null }) { ending = null; inline.act { end(one.id); all = all?.filterNot { it.id == one.id } } } }
}

private fun name(it: AccountSession) = it.device_name?.ifBlank { null } ?: when (it.client_type) { "ios" -> "iPhone"; "macos" -> "Mac"; "android" -> "Android"; "web" -> "Web"; "cli" -> "CLI"; else -> it.client_type.ifBlank { "?" } }

@Composable
private fun Session(it: AccountSession, words: Words, last: Boolean, onTap: (() -> Unit)?) {
    val place = listOfNotNull(it.city?.ifBlank { null }, it.country?.ifBlank { null }).let { if (it.size == 2) words.with(R.string.place, it[0], it[1]) else it.firstOrNull().orEmpty() }; val seen = if (it.current) null else words.times.short(it.last_active_at, java.time.LocalDate.now())
    CardRow(name(it), icon = { Icon(Icons.Device, null, color = Inline.colors.quiet) }, under = listOfNotNull(it.client_version?.ifBlank { null }?.let { v -> words.with(R.string.inline_version, v) }, place.ifEmpty { null }, seen).joinToString(" · "), last = last, onTap = onTap)
}
