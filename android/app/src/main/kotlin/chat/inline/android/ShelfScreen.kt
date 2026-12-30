package chat.inline.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.data.Line
import chat.inline.core.data.Lines
import chat.inline.core.engine.Link
import chat.inline.protocol.Message
import chat.inline.protocol.SearchMessagesFilter
import chat.inline.protocol.User
import chat.inline.timeline.Live
import chat.inline.timeline.Picture
import chat.inline.ui.CardRow
import chat.inline.ui.Choice
import chat.inline.ui.Empty
import chat.inline.ui.Icon
import chat.inline.ui.IconTile
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.Tile
import chat.inline.ui.Type
import chat.inline.ui.floating
import chat.inline.ui.rememberPicture
import chat.inline.ui.tap
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first

/** What a chat has of one kind, the newest first. The server is asked for more of them as someone goes on. */
@Stable private class Kept(private val account: Account, private val chat: Long, val what: SearchMessagesFilter) {
    var all by mutableStateOf<List<Message>>(emptyList()); private set
    /** There are no more. */
    var done by mutableStateOf(false); private set
    var failed by mutableStateOf(false); private set
    private var busy = false

    suspend fun more() {
        if (busy || done) return
        busy = true; failed = false
        try { failed = !quietly { val new = account.with(chat, what, all.lastOrNull()?.id).filter { one -> all.none { it.id == one.id } }; all = all + new; done = new.isEmpty() } } finally { busy = false }
    }
}

private enum class Part(val title: Int, val what: SearchMessagesFilter, val icon: Icons, val nothing: Int) {
    Look(R.string.media, SearchMessagesFilter.FILTER_PHOTO_VIDEO, Icons.Photo, R.string.no_media), Files(R.string.files, SearchMessagesFilter.FILTER_DOCUMENTS, Icons.File, R.string.no_files),
    Links(R.string.links, SearchMessagesFilter.FILTER_LINKS, Icons.Link, R.string.no_links), Voice(R.string.voices, SearchMessagesFilter.FILTER_VOICE_MEMOS, Icons.Play, R.string.no_voices),
}

/** The photos, files, links and voice messages of a chat. */
@Composable
internal fun ShelfScreen(core: Core, inline: Core.State.SignedIn, chat: Long, way: Way) {
    val words = LocalWords.current; val account = inline.account; val scope = rememberCoroutineScope(); val context = LocalContext.current; val link by account.link.collectAsStateWithLifecycle()
    var at by rememberSaveable { mutableIntStateOf(0) }; val all = remember(chat) { Part.entries.map { Kept(account, chat, it.what) } }; val part = Part.entries[at]; val kept = all[at]
    LaunchedEffect(kept, link) { if (link == Link.Online && kept.all.isEmpty()) kept.more() }
    // The same as the chat makes of them, so that all that can be done with them there can be done here.
    var names by remember { mutableStateOf(emptyMap<Long, User>()) }
    val page by produceState<Page?>(null, kept, kept.all, words) {
        val messages = kept.all; quietly { names = account.users(messages.mapTo(HashSet()) { it.from_id }) }; val me = account.self.first()?.id ?: 0
        val lines = Lines(messages.map { Line(it.id, it) }, null, false); value = Page(lines, Rows(words).of(lines, Around(me, direct = false, names)), null)
    }
    val deeds = remember(chat) { Deeds(core, inline, chat, context, scope, { page }, {}, way::go) }; val live by remember(deeds) { deeds.live(snapshotFlow { page }.filterNotNull()) }.collectAsStateWithLifecycle(Live())
    fun show(message: Long) = way.go(Place.Chat(chat, message))
    Box {
        Screen(bar = {
            RoundButton(Icons.Back, words[R.string.back], onTap = way::back)
            Row(Modifier.weight(1f).height(44.dp).floating().padding(3.dp)) { Part.entries.forEachIndexed { i, one ->
                Box(Modifier.weight(1f).fillMaxHeight().background(if (i == at) Inline.colors.text.copy(alpha = 0.07f) else Color.Transparent, CircleShape).tap(CircleShape, role = Role.Tab) { at = i }.semantics { selected = i == at }, Alignment.Center) { Text(words[one.title], style = Type.small.copy(fontWeight = FontWeight.Medium), color = if (i == at) Inline.colors.accent else Inline.colors.text, lines = 1) }
            } }
        }) { room ->
            if (kept.all.isEmpty()) return@Screen Box(Modifier.fillMaxSize(), Alignment.Center) { if (kept.done) Empty(part.icon, words[part.nothing]) else if (link == Link.Online && !kept.failed) Spinner(size = 26.dp, color = Inline.colors.quiet) else Text(words[R.string.no_connection], color = Inline.colors.quiet) }
            val more: suspend () -> Unit = { kept.more() }
            if (part == Part.Look) {
                val pictures = remember(page) { page?.takeIf { it.lines.lines.firstOrNull()?.message === kept.all.firstOrNull() }?.rows.orEmpty().flatMap { row -> /* Not what stands in their words: that has no message of its own to go to. */ row.pictures.asReversed().filterNot { it.sticker } } }
                LazyVerticalGrid(GridCells.Adaptive(108.dp), Modifier.fillMaxSize(), contentPadding = room, horizontalArrangement = Arrangement.spacedBy(2.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    items(pictures, key = { it.key }) { one -> Small(one, words, { deeds.view(one) }, { show(one.key) }, { deeds.save(one) }, { deeds.share(one) }) }
                    if (!kept.done) item(key = "more", span = { GridItemSpan(maxLineSpan) }) { More(kept, link, words, more) }
                }
            } else LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(top = room.calculateTopPadding() + 4.dp, bottom = room.calculateBottomPadding())) {
                things(part, kept.all, names, live, words, deeds, { link -> open(context, link) }, { link -> copy(context, link) }, ::show)
                if (!kept.done) item(key = "more") { More(kept, link, words, more) }
            }
        }
        deeds.viewed?.let { (all, at) -> Viewer(core, deeds, all, at) { deeds.viewed = null } }
    }
}

/** Comes into sight at the end, and gets what is after it. */
@Composable
private fun More(kept: Kept, link: Link, words: Words, more: suspend () -> Unit) {
    LaunchedEffect(kept, link, kept.all.size) { if (link == Link.Online) more() }
    Box(Modifier.fillMaxWidth().padding(20.dp), Alignment.Center) { if (kept.failed || link != Link.Online) Text(words[R.string.no_connection], style = Type.small, color = Inline.colors.quiet) else Spinner(color = Inline.colors.quiet) }
}

@Composable
private fun Small(one: Picture, words: Words, view: () -> Unit, show: () -> Unit, save: () -> Unit, share: () -> Unit) {
    var menu by remember { mutableStateOf(false) }; val picture = rememberPicture(one.source, 130.dp)
    Box(Modifier.aspectRatio(1f).background(Inline.colors.fill).tap(onLong = { menu = true }, onTap = view)) {
        if (picture != null) Image(remember(picture) { picture.asImageBitmap() }, one.title, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
        if (one.video) Row(Modifier.align(Alignment.BottomStart).padding(5.dp).background(Color.Black.copy(alpha = 0.5f), CircleShape).padding(horizontal = 6.dp, vertical = 2.dp), Arrangement.spacedBy(3.dp), Alignment.CenterVertically) { Icon(Icons.Play, null, size = 11.dp, color = Color.White); one.length?.let { Text(it, style = Type.tiny, color = Color.White, lines = 1) } }
        Menu(menu, { menu = false }, listOf(Choice(words[R.string.show_in_chat], Icons.Chats, onTap = show), Choice(words[R.string.save_to_phone], Icons.Save, onTap = save), Choice(words[R.string.share], Icons.Share, onTap = share)))
    }
}

private fun LazyListScope.things(part: Part, messages: List<Message>, names: Map<Long, User>, live: Live, words: Words, deeds: Deeds, open: (String) -> Unit, copy: (String) -> Unit, show: (Long) -> Unit) = items(messages, key = { it.id }) { message ->
    val from = names[message.from_id]?.let(words::name); val day = words.times.short(message.date, java.time.LocalDate.now())
    if (part == Part.Links) Links(message.links(), listOfNotNull(from, day).joinToString(" · "), words, open, copy) { show(message.id) }
    else {
        var menu by remember { mutableStateOf(false) }; val document = message.media?.document?.document; val voice = message.media?.voice?.voice; val going = live.parts[message.id]; val playing = live.playing?.takeIf { it.key == message.id }
        Box {
            CardRow(document?.file_name?.ifBlank { null } ?: words[if (voice != null) R.string.voice else R.string.file], icon = { if (going != null) Box(Modifier.size(28.dp), Alignment.Center) { Spinner(color = Inline.colors.quiet) } else IconTile(if (voice == null) Icons.File else if (playing?.on == true) Icons.Pause else Icons.Play, Tile.Blue) },
                under = listOfNotNull(document?.let { words.size(it.size) } ?: voice?.let { words.length(it.duration) }, from, day).joinToString(" · "), onLong = { menu = true }, onTap = { deeds.touch(message.id) })
            Menu(menu, { menu = false }, listOf(Choice(words[R.string.show_in_chat], Icons.Chats) { show(message.id) }, Choice(words[R.string.save_to_phone], Icons.Save) { deeds.thing(message.id)?.let(deeds::save) }, Choice(words[R.string.share], Icons.Share) { deeds.thing(message.id)?.let(deeds::share) }))
        }
    }
}

@Composable
private fun Links(all: List<String>, under: String, words: Words, open: (String) -> Unit, copy: (String) -> Unit, show: () -> Unit) {
    for (one in all) {
        var menu by remember { mutableStateOf(false) }
        Box {
            CardRow(one.substringAfter("://").removePrefix("www.").removeSuffix("/"), icon = { IconTile(Icons.Link, Tile.Indigo) }, under = under, onLong = { menu = true }, onTap = { open(one) })
            Menu(menu, { menu = false }, listOf(Choice(words[R.string.show_in_chat], Icons.Chats, onTap = show), Choice(words[R.string.copy_link], Icons.Copy) { copy(one) }))
        }
    }
}
