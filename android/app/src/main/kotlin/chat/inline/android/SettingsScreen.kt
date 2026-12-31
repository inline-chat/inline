package chat.inline.android

import android.content.ActivityNotFoundException
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.engine.Link
import chat.inline.protocol.AccountSession
import chat.inline.protocol.User
import chat.inline.protocol.UsernameAvailability
import chat.inline.ui.Avatar
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.Choice
import chat.inline.ui.ChoiceRow
import chat.inline.ui.FaceRow
import chat.inline.ui.FormField
import chat.inline.ui.Icon
import chat.inline.ui.IconTile
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.PlainField
import chat.inline.ui.Question
import chat.inline.ui.Screen
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.Tile
import chat.inline.ui.TitleBar
import chat.inline.ui.Type
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Cards under each other, on grey. */
@Composable
internal fun Cards(title: String, onBack: () -> Unit, icon: Icons = Icons.Back, action: @Composable () -> Unit = {}, content: @Composable ColumnScope.() -> Unit) {
    val words = LocalWords.current
    Screen(background = Inline.colors.ground, bar = { TitleBar(title, words[R.string.back], onBack, icon) { action() } }) { room ->
        Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(room).padding(top = 8.dp, bottom = 24.dp), Arrangement.spacedBy(22.dp), Alignment.CenterHorizontally, content)
    }
}

@Composable
fun SettingsScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val context = LocalContext.current; val scope = rememberCoroutineScope(); val me by inline.account.self.collectAsStateWithLifecycle(null); val dark by core.dark.collectAsStateWithLifecycle()
    Cards(words[R.string.settings], way::back) {
        me?.let { user -> Card { FaceRow(user.face(), words.name(user), under = user.email ?: user.username?.let { "@$it" }, size = 52.dp, onTap = { way.go(Place.Me) }) { Icon(Icons.Next, null, size = 18.dp, color = Inline.colors.faint) } } }
        Card {
            CardRow(words[R.string.notifications], icon = { IconTile(Icons.Bell, Tile.Red) }, more = true, onTap = { way.go(Place.Notify) })
            CardRow(words[R.string.look], icon = { IconTile(Icons.Look, Tile.Indigo) }, value = words[look(dark)], more = true, onTap = { way.go(Place.Look) })
            CardRow(words[R.string.data], icon = { IconTile(Icons.Save, Tile.Green) }, more = true, onTap = { way.go(Place.Data) })
            CardRow(words[R.string.devices], icon = { IconTile(Icons.Device, Tile.Blue) }, more = true, last = true, onTap = { way.go(Place.Devices) })
        }
        Card {
            CardRow(words[R.string.help], icon = { IconTile(Icons.Help, Tile.Green) }, more = true, onTap = { open(context, "https://inline.chat/docs") })
            if (parts != null) CardRow("Parts", icon = { IconTile(Icons.Parts, Tile.Purple) }, more = true, onTap = { way.go(Place.Parts) })
            CardRow(words[R.string.copy_report], icon = { IconTile(Icons.Copy, Tile.Orange) }, under = words[R.string.copy_report_under], onTap = { scope.launch { copy(context, core.report.text()); core.notices.show(words[R.string.copied]) } })
            CardRow(words[R.string.version], icon = { IconTile(Icons.Info, Tile.Grey) }, value = core.version, last = true)
        }
    }
}

private fun look(dark: Boolean?) = when (dark) { null -> R.string.look_phone; true -> R.string.look_dark; false -> R.string.look_light }

@Composable
fun LookScreen(core: Core, way: Way) {
    val words = LocalWords.current; val dark by core.dark.collectAsStateWithLifecycle(); val all = listOf(null, false, true)
    val twice by core.twice.collectAsStateWithLifecycle(); val deeds = Core.Twice.entries
    Cards(words[R.string.look], way::back) {
        Card { all.forEachIndexed { i, one -> ChoiceRow(words[look(one)], dark == one, i == all.size - 1) { core.dark(one) } } }
        Card(title = words[R.string.twice]) { deeds.forEachIndexed { i, one -> ChoiceRow(when (one) { Core.Twice.Ack -> words[R.string.ack]; Core.Twice.Reply -> words[R.string.reply]; Core.Twice.Heart -> "❤️"; Core.Twice.ThumbsUp -> "👍"; Core.Twice.Emoji -> words[R.string.more_emoji]; Core.Twice.Nothing -> words[R.string.twice_nothing] }, twice == one, i == deeds.size - 1) { core.twice(one) } } }
    }
}

@Composable
fun MeScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val me by inline.account.self.collectAsStateWithLifecycle(null)
    // Not before it is known who they are: what was typed would be taken for that of someone else, and go when the page is made anew.
    me?.let { Me(core, inline, it, way) } ?: Cards(LocalWords.current[R.string.account], way::back) {}
}

@Composable
private fun Me(core: Core, inline: Core.State.SignedIn, user: User, way: Way) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); var leaving by remember { mutableStateOf(false) }; var saving by remember { mutableStateOf(false) }
    var first by rememberSaveable(user.first_name) { mutableStateOf(user.first_name.orEmpty()) }; var last by rememberSaveable(user.last_name) { mutableStateOf(user.last_name.orEmpty()) }
    var username by rememberSaveable(user.username) { mutableStateOf(user.username.orEmpty()) }; var about by rememberSaveable(user.bio) { mutableStateOf(user.bio.orEmpty()) }; val link by inline.account.link.collectAsStateWithLifecycle()
    // Null while the server is asked, or can't be.
    var free by remember { mutableStateOf<UsernameAvailability?>(null) }; val other = username.trim() != user.username.orEmpty()
    LaunchedEffect(username, other, link) { free = null; if (other && username.isNotBlank() && link == Link.Online) { delay(350); quietly { free = inline.account.username(username.trim()).second } } }
    val renamed = first.isNotBlank() && (first.trim() != user.first_name.orEmpty() || last.trim() != user.last_name.orEmpty()); val told = about.trim() != user.bio.orEmpty()
    // Their own with other capitals counts as well.
    val named = other && (free == UsernameAvailability.USERNAME_AVAILABLE || free == UsernameAvailability.USERNAME_CURRENT)
    val changed = (renamed || told || named) && first.isNotBlank() && (!other || named)
    fun save() { if (!changed || saving) return; saving = true; scope.launch { inline.act { if (renamed) rename(first.trim(), last.trim()); if (told) about(about.trim()); if (named) takeUsername(username.trim()) }.join(); saving = false } }
    // The phone's own picker needs no permission.
    var picturing by remember { mutableStateOf(false) }; var menu by remember { mutableStateOf(false) }
    fun picture(from: Uri?) { picturing = true; scope.launch { try { inline.act { val file = from?.let { try { core.attach.face(it) } catch (trouble: NotSent) { core.notices.show(words[trouble.say]); return@act } }; try { face(file) } finally { file?.delete() } }.join() } finally { picturing = false } } }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { it?.let(::picture) }
    fun pick() { try { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) } catch (_: ActivityNotFoundException) { scope.launch { core.notices.show(words[R.string.no_app]) } } }
    Cards(words[R.string.account], way::back, action = { if (saving) Spinner(Modifier.padding(12.dp)) else if (changed) TextButton(words[R.string.save], onTap = { save() }) }) {
        val has = user.profile_photo != null
        Column(horizontalAlignment = Alignment.CenterHorizontally) { Box(contentAlignment = Alignment.Center) { Avatar(user.face(), 92.dp); if (picturing) Spinner(size = 30.dp) }
            Box { TextButton(words[if (has) R.string.change_photo else R.string.add_photo], enabled = !picturing) { if (has) menu = true else pick() }; Menu(menu, { menu = false }, listOf(Choice(words[R.string.pick_photo], Icons.Photo) { pick() }, Choice(words[R.string.remove_photo], Icons.Trash, danger = true) { picture(null) })) } }
        val name = KeyboardOptions(KeyboardCapitalization.Words, imeAction = ImeAction.Done)
        Column(Modifier.padding(horizontal = 16.dp), Arrangement.spacedBy(8.dp)) { FormField(first, { first = it }, words[R.string.first_name], keyboard = name, onDone = { save() }); FormField(last, { last = it }, words[R.string.last_name], keyboard = name, onDone = { save() }) }
        Column(Modifier.padding(horizontal = 16.dp), Arrangement.spacedBy(6.dp)) {
            FormField(username, { username = it.removePrefix("@").take(40) }, words[R.string.username], wrong = free in TAKEN, keyboard = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Done), onDone = { save() })
            if (other && username.isNotBlank()) Text(words[when (free) { UsernameAvailability.USERNAME_AVAILABLE, UsernameAvailability.USERNAME_CURRENT -> R.string.username_free; UsernameAvailability.USERNAME_TAKEN, UsernameAvailability.USERNAME_RESERVED -> R.string.username_taken; UsernameAvailability.USERNAME_INVALID -> R.string.username_wrong; else -> R.string.username_asking }], Modifier.padding(horizontal = 18.dp), Type.small, if (free in TAKEN) Inline.colors.danger else Inline.colors.quiet)
        }
        Card(title = words[R.string.bio]) { PlainField(about, { about = it.take(BIO) }, words[R.string.bio_hint], Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp), lines = 6, keyboard = KeyboardOptions(KeyboardCapitalization.Sentences)) }
        user.email?.let { Card { CardRow(words[R.string.email], value = it, last = true) } }
        Card { CardRow(words[R.string.sign_out], icon = { Icon(Icons.Leave, null, color = Inline.colors.danger) }, color = Inline.colors.danger, last = true, onTap = { leaving = true }) }
    }
    if (leaving) Question(words[R.string.sign_out_question], words[R.string.sign_out_under], words[R.string.sign_out], words[R.string.cancel], onNo = { leaving = false }) { leaving = false; core.leave() }
}

@Composable
fun DevicesScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val account = inline.account; var all by remember { mutableStateOf<List<AccountSession>?>(null) }; var failed by remember { mutableStateOf(false) }; var ending by remember { mutableStateOf<AccountSession?>(null) }
    // Again when the connection is back, until they are there.
    val link by account.link.collectAsStateWithLifecycle(); LaunchedEffect(link) { if (all == null && (link == Link.Online || !failed)) { failed = false; failed = !account.online() || !quietly { all = account.sessions() } } }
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

private val TAKEN = setOf(UsernameAvailability.USERNAME_TAKEN, UsernameAvailability.USERNAME_RESERVED, UsernameAvailability.USERNAME_INVALID)
private const val BIO = 300

private fun name(it: AccountSession) = it.device_name?.ifBlank { null } ?: when (it.client_type) { "ios" -> "iPhone"; "macos" -> "Mac"; "android" -> "Android"; "web" -> "Web"; "cli" -> "CLI"; else -> it.client_type.ifBlank { "?" } }

@Composable
private fun Session(it: AccountSession, words: Words, last: Boolean, onTap: (() -> Unit)?) {
    val place = listOfNotNull(it.city?.ifBlank { null }, it.country?.ifBlank { null }).let { if (it.size == 2) words.with(R.string.place, it[0], it[1]) else it.firstOrNull().orEmpty() }; val seen = if (it.current) null else words.times.short(it.last_active_at, java.time.LocalDate.now())
    CardRow(name(it), icon = { Icon(Icons.Device, null, color = Inline.colors.quiet) }, under = listOfNotNull(it.client_version?.ifBlank { null }?.let { v -> words.with(R.string.inline_version, v) }, place.ifEmpty { null }, seen).joinToString(" · "), last = last, onTap = onTap)
}
