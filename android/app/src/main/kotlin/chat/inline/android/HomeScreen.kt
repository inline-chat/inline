package chat.inline.android

import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.Doing
import chat.inline.core.engine.Link
import chat.inline.protocol.UpdateComposeAction.ComposeAction
import chat.inline.ui.Avatar
import chat.inline.ui.Choice
import chat.inline.ui.Empty
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.Question
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.SearchField
import chat.inline.ui.SectionTitle
import chat.inline.ui.Shapes
import chat.inline.ui.Spinner
import chat.inline.ui.Swipe
import chat.inline.ui.SwipeRow
import chat.inline.ui.Tab
import chat.inline.ui.TabBar
import chat.inline.ui.TabBarHeight
import chat.inline.ui.Text
import chat.inline.ui.Tile
import chat.inline.ui.TitleBar
import chat.inline.ui.Type
import chat.inline.ui.floating
import chat.inline.ui.lineBelow
import chat.inline.ui.tap
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** Every chat, the ones that are kept open, and the search. */
@Composable
fun HomeScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val scope = rememberCoroutineScope(); val shown by inline.lists.shown.collectAsStateWithLifecycle(); val account = inline.account
    var tab by rememberSaveable { mutableIntStateOf(0) }; var query by rememberSaveable { mutableStateOf("") }; val all = rememberLazyListState(); val open = rememberLazyListState(); val found = rememberLazyListState(); var asked by remember { mutableIntStateOf(0) }
    BackHandler(tab != 0) { tab = 0 }
    var making by remember { mutableStateOf(false) }
    fun make() {
        if (making) return
        making = true
        scope.launch { try { inline.soon { way.go(Place.Chat(create(shown.space?.id))) } } finally { making = false } }
    }
    Screen(
        bar = { if (tab == SEARCH) SearchField(query, { query = it }, words[R.string.search_hint], words[R.string.clear], asked = asked) else HomeBar(shown, account, { inline.lists.space.value = it }, way) },
        bottomRoom = TabBarHeight + 26.dp,
        bottom = {
            val tabs = listOf(Tab(Icons.Chats, words[R.string.all_chats]), Tab(Icons.Open, words[R.string.open], shown.count), Tab(Icons.Search, words[R.string.search]))
            TabBar(tabs, tab, Icons.Compose, words[R.string.new_thread], { make() }) { if (it == SEARCH) asked++; if (it == tab) scope.launch { listOf(all, open, found)[it].animateScrollToItem(0) } else tab = it }
        },
    ) { padding ->
        when (tab) {
            0 -> ChatList(shown.all, Kind.All, all, inline, padding, way) { Nothing(shown, account, Icons.Chats, words[R.string.no_chats], words[R.string.no_chats_under]) }
            1 -> ChatList(shown.open, Kind.Open, open, inline, padding, way) { Nothing(shown, account, Icons.Open, words[R.string.no_open_chats], words[R.string.no_open_chats_under]) }
            else -> SearchResults(inline.looking, query, inline, shown.lines, found, padding) { chat, message -> way.go(Place.Chat(chat, message)) }
        }
        Stranger(core, account, Modifier.padding(top = padding.calculateTopPadding()))
        if (shown.known) AskToNotify(core)
    }
}

/** The server says again and again that it doesn't know this session. What is here stays readable, and only the person decides to give it up. */
@Composable
private fun Stranger(core: Core, account: Account, modifier: Modifier) {
    val stranger by account.stranger.collectAsStateWithLifecycle(); val words = LocalWords.current; var sure by remember { mutableStateOf(false) }
    if (!stranger) return
    Row(modifier.padding(horizontal = 16.dp).fillMaxWidth().floating(Shapes.card).tap(Shapes.card) { sure = true }.padding(horizontal = 16.dp, vertical = 11.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Icon(Icons.Lock, null, size = 21.dp, color = Inline.colors.danger)
        Column(Modifier.weight(1f)) { Text(words[R.string.stranger], style = Type.name); Text(words[R.string.stranger_under], style = Type.small, color = Inline.colors.quiet) }
    }
    if (sure) Question(words[R.string.stranger], words[R.string.sign_out_under], words[R.string.sign_in_again], words[R.string.cancel], onNo = { sure = false }) { sure = false; core.leave() }
}

private const val SEARCH = 2

@Composable
private fun androidx.compose.foundation.layout.RowScope.HomeBar(shown: Shown, account: Account, choose: (Long?) -> Unit, way: Way) {
    val words = LocalWords.current; val link by account.link.collectAsStateWithLifecycle(); var spaces by remember { mutableStateOf(false) }; var more by remember { mutableStateOf(false) }
    Box(Modifier.weight(1f)) {
        val title = shown.space?.name ?: words[R.string.home]
        Row(Modifier.tap(CircleShape, label = words[R.string.choose_space]) { spaces = true }.padding(horizontal = 6.dp, vertical = 6.dp).semantics { heading() }, Arrangement.spacedBy(5.dp), Alignment.CenterVertically) {
            Text(title, Modifier.weight(1f, fill = false), Type.large, lines = 1); Icon(Icons.Down, null, Modifier.padding(top = 3.dp), 17.dp, Inline.colors.faint)
        }
        Menu(spaces, { spaces = false }, listOf(Choice(words[R.string.home], Icons.Home, chosen = shown.space == null) { choose(null) }) + shown.spaces.mapIndexed { i, space -> Choice(space.name, Icons.People, chosen = space.id == shown.space?.id, apart = i == 0) { choose(space.id) } } +
            listOfNotNull(shown.space?.let { here -> Choice(words[R.string.about_space], Icons.Info, apart = true) { way.go(Place.Space(here.id)) } }, Choice(words[R.string.new_space], Icons.Plus, apart = shown.space == null) { way.go(Place.NewSpace) }))
    }
    if (link == Link.Connecting || link == Link.Waiting) Spinner(Modifier.padding(horizontal = 8.dp).semantics { contentDescription = words[if (link == Link.Waiting) R.string.offline else R.string.connecting] }, color = Inline.colors.quiet)
    Box { RoundButton(Icons.More, words[R.string.more]) { more = true }; Menu(more, { more = false }, listOf(Choice(words[R.string.archived_chats], Icons.Archive) { way.go(Place.Archive) }, Choice(words[R.string.settings], Icons.Settings) { way.go(Place.Settings) })) }
    shown.me?.let { me -> Avatar(me.face(), 44.dp, Modifier.tap(CircleShape) { way.go(Place.Settings) }.semantics { contentDescription = words[R.string.settings] }) }
}

@Composable
fun ArchiveScreen(inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val shown by inline.lists.shown.collectAsStateWithLifecycle()
    Screen(bar = { TitleBar(words[R.string.archived_chats], words[R.string.back], way::back) }) { padding ->
        ChatList(shown.archived, Kind.Archived, rememberLazyListState(), inline, padding, way) { Nothing(shown, inline.account, Icons.Archive, words[R.string.no_archived_chats]) }
    }
}

/** There is nothing in a list, or nothing yet: right after signing in, the chats are still on their way. */
@Composable
private fun Nothing(shown: Shown, account: Account, icon: Icons, title: String, under: String? = null) {
    if (!shown.ready) return
    if (shown.known) return Empty(icon, title, Modifier.fillMaxSize(), under)
    val link by account.link.collectAsStateWithLifecycle(); val words = LocalWords.current; var long by remember { mutableStateOf(false) }; LaunchedEffect(link) { long = false; delay(4_000); long = true }
    Box(Modifier.fillMaxSize(), Alignment.Center) { if (link == Link.Online || !long) Spinner(size = 26.dp, color = Inline.colors.quiet) else Empty(Icons.Retry, words[if (link == Link.Waiting) R.string.offline else R.string.no_connection]) }
}

enum class Kind { All, Open, Archived }

@Composable
private fun ChatList(items: List<Item>, kind: Kind, list: LazyListState, inline: Core.State.SignedIn, padding: PaddingValues, way: Way, empty: @Composable () -> Unit) {
    if (items.isEmpty()) return empty()
    val doing by inline.account.doing.collectAsStateWithLifecycle()
    // Someone at the top stays there when another chat moves up. Before the new list is laid out, or it has moved already.
    val top = (items.getOrNull(1) as? Item.Chat ?: items[0] as? Item.Chat)?.line?.id; val before = remember { longArrayOf(0) }
    SideEffect { if (top != null && top != before[0]) { if (list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0) list.requestScrollToItem(0); before[0] = top } }
    LazyColumn(Modifier.fillMaxSize(), list, contentPadding = padding) {
        items(items, key = { when (it) { is Item.Title -> it.text; is Item.Chat -> it.line.id } }, contentType = { it is Item.Title }) { item ->
            val moving = Modifier.animateItem(placementSpec = spring(1f, 555f, IntOffset.VisibilityThreshold))
            when (item) { is Item.Title -> SectionTitle(item.text, moving); is Item.Chat -> ChatEntry(item, kind, doing[item.line.id], inline, moving) { way.go(Place.Chat(item.line.id)) } }
        }
    }
}

/** A chat in a list, with everything that can be done with it there. */
@Composable
private fun ChatEntry(item: Item.Chat, kind: Kind, doing: List<Doing>?, inline: Core.State.SignedIn, modifier: Modifier, onTap: () -> Unit) {
    val words = LocalWords.current; val line = item.line; val id = line.id; var menu by remember { mutableStateOf(false) }
    fun read() { inline.act { if (line.unread) read(id) else unread(id) } }
    fun pin() { inline.act { pin(id, !line.pinned) } }
    fun close() = inline.act(R.string.closed, { open(id, true); if (line.pinned) pin(id, true) }) { open(id, false) }
    fun archive() = inline.act(R.string.archived, { archive(id, false) }) { archive(id, true) }
    fun restore() { inline.act { archive(id, false) } }
    val right = Swipe(Icons.Unread, words[if (line.unread) R.string.mark_read else R.string.mark_unread], Tile.Blue, onDone = { read() })
    val left = when (kind) {
        Kind.All -> Swipe(Icons.Archive, words[R.string.archive], Tile.Red, leaves = true, onDone = { archive() })
        Kind.Open -> Swipe(Icons.Close, words[R.string.close], Tile.Grey, leaves = true, onDone = { close() })
        Kind.Archived -> Swipe(Icons.Archive, words[R.string.unarchive], Tile.Blue, leaves = true, onDone = { restore() })
    }
    SwipeRow(right, left, modifier) {
        ChatRow(line, doing, !item.last, { menu = true }, onTap)
        val choices = buildList {
            add(Choice(right.title, Icons.Unread, onTap = { read() }))
            if (kind != Kind.Archived) add(Choice(words[if (line.pinned) R.string.unpin else R.string.pin], if (line.pinned) Icons.Unpin else Icons.Pin, onTap = { pin() }))
            add(Choice(words[if (line.muted) R.string.unmute else R.string.mute], if (line.muted) Icons.Bell else Icons.Mute) { inline.act { mute(id, !line.muted) } })
            line.following?.let { following -> add(Choice(words[if (following) R.string.unfollow else R.string.follow], Icons.Follow) { inline.act { follow(id, !following) } }) }
            if (kind == Kind.Archived) add(Choice(words[R.string.unarchive], Icons.Archive, apart = true, onTap = { restore() })) else {
                add(if (line.open) Choice(words[R.string.close], Icons.Close, apart = true, onTap = { close() }) else Choice(words[R.string.keep_open], Icons.Open, apart = true) { inline.act { open(id, true) } })
                add(Choice(words[R.string.archive], Icons.Archive, onTap = { archive() }))
            }
        }
        Menu(menu, { menu = false }, choices)
    }
}

@Composable
private fun ChatRow(line: ChatLine, doing: List<Doing>?, separate: Boolean, onLong: () -> Unit, onTap: () -> Unit) {
    val words = LocalWords.current; val colors = Inline.colors
    Row(Modifier.fillMaxWidth().tap(onLong = onLong, onTap = onTap).lineBelow(SIDE + 44.dp + 11.dp, separate).defaultMinSize(minHeight = 64.dp).padding(end = SIDE, top = 6.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.width(SIDE), Alignment.Center) { if (line.unread) Box(Modifier.size(8.dp).background(if (line.muted) colors.faint else colors.accent, CircleShape).semantics { contentDescription = words[R.string.unread] }) }
        Avatar(line.face, 44.dp)
        Column(Modifier.weight(1f).padding(start = 11.dp), Arrangement.spacedBy(1.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Row(Modifier.weight(1f), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                    Text(line.title, Modifier.weight(1f, fill = false), if (line.unread) bold else Type.name, lines = 1)
                    if (line.muted) Icon(Icons.Mute, words[R.string.muted], size = 13.dp, color = colors.faint)
                }
                if (line.stuck) Box(Modifier.size(with(LocalDensity.current) { 15.sp.toDp() }).background(colors.danger, CircleShape).semantics { contentDescription = words[R.string.failed_to_send] }, Alignment.Center) { Text("!", style = Type.tiny.copy(fontWeight = FontWeight.Bold), color = Color.White, lines = 1) }
                if (line.meant) Text("@", Modifier.semantics { contentDescription = words[R.string.mentioned] }, Type.small.copy(fontWeight = FontWeight.SemiBold), colors.accent, 1)
                Text(line.time, style = Type.tiny, color = colors.faint, lines = 1)
            }
            val under = if (doing != null) AnnotatedString(words[if (doing.all { it.action == ComposeAction.WORKING }) R.string.working else if (doing.all { it.action == ComposeAction.RECORDING_VOICE }) R.string.recording else R.string.typing]) else remember(line, colors) {
                buildAnnotatedString {
                    fun before(it: String) = withStyle(SpanStyle(colors.text.copy(alpha = 0.72f), fontWeight = FontWeight.Medium)) { append("$it: ") }
                    if (line.draft != null) { before(words[R.string.draft]); append(line.draft.replace('\n', ' ')) } else { line.sender?.let(::before); append(line.text) }
                }
            }
            Text(under, style = Type.small.copy(fontSize = Type.small.fontSize * 1.07f, lineHeight = Type.body.lineHeight), color = if (doing != null) colors.accent else colors.quiet, lines = 1)
        }
    }
}

private val bold = Type.name.copy(fontWeight = FontWeight.SemiBold)
private val SIDE = 24.dp
