package chat.inline.android

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.view.View
import android.view.ViewTreeObserver
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.spring
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.content.IntentCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.ui.NavDisplay
import chat.inline.core.engine.Link
import chat.inline.core.engine.Refusal
import chat.inline.ui.Inline
import chat.inline.ui.InlineTheme
import chat.inline.ui.LocalPictures
import chat.inline.ui.NoticePlace
import chat.inline.ui.Question
import chat.inline.ui.Shapes
import chat.inline.ui.Spinner
import chat.inline.ui.TabBarHeight
import chat.inline.ui.floating
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val core = (application as InlineApp).core
        // For scripts: opens the made-up account if there is no other and a chat in it. Does nothing in release builds.
        if (savedInstanceState == null && demo != null && intent.getBooleanExtra("demo", false)) lifecycleScope.launch { demo?.invoke(core) }
        // From the list of recent apps it comes with what was shared when it was opened the first time.
        if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) asked(intent)
        // Android ended the app while the person looked for the code to sign in with: the link still counts.
        savedInstanceState?.getString(LINK)?.let { if (core.door.value == null) { link = it; core.door.value = Door.of(it) } }
        val first = if (demo != null) intent.getLongExtra("chat", 0).takeIf { it != 0L } else null
        setContent {
            val chosen by core.dark.collectAsStateWithLifecycle(); val dark = chosen ?: isSystemInDarkTheme(); val words by core.words.collectAsStateWithLifecycle()
            // The clock and the phone's own buttons are on top of our background, without one of theirs.
            DisposableEffect(dark) { (if (dark) SystemBarStyle.dark(0) else SystemBarStyle.light(0, 0)).let { enableEdgeToEdge(it, it) }; onDispose {} }
            InlineTheme(dark) { CompositionLocalProvider(LocalWords provides words, LocalPictures provides core.photos) { Root(core, first) } }
        }
        if (core.empty) hold(core)
    }

    /** The one that waits until someone is signed in. */
    private var link: String? = null
    override fun onSaveInstanceState(outState: Bundle) { super.onSaveInstanceState(outState); if ((application as InlineApp).core.door.value != null) outState.putString(LINK, link) }

    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); asked(intent) }

    /** What brought the person here, beside the app's icon. */
    private fun asked(intent: Intent) {
        val core = (application as InlineApp).core
        when (intent.action) { Bell.OPEN -> Bell.chat(intent.data)?.let { core.going.value = Place.Chat(it) }; Bell.SET -> core.going.value = Place.Notify; Intent.ACTION_VIEW -> intent.dataString?.let { text -> Door.of(text)?.let { link = text; core.door.value = it } }; else -> shared(intent) }
    }

    /** Something that another app shares. A chat is picked for it. */
    private fun shared(intent: Intent) {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return
        // Another app fills this in, and can put anything there. What it has besides is only for the preview in the list of apps.
        val files = try { if (intent.action == Intent.ACTION_SEND) listOfNotNull(IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)) else IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty().filterNotNull() } catch (_: RuntimeException) { emptyList() }
        val text = try { intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim()?.take(20_000).orEmpty() } catch (_: RuntimeException) { "" }
        if (files.isEmpty() && text.isEmpty()) return
        val core = (application as InlineApp).core; core.handed = Handed(text, files.take(MOST)); core.asked.value++
        if (files.size > MOST) lifecycleScope.launch { core.notices.show(core.words.value.count(R.plurals.at_once, MOST)) }
    }

    /** What Android shows while the app starts stays until we have something to show, so that no empty page comes between. After a second it goes anyway. */
    private fun hold(core: Core) {
        // The lists are put together only for someone who looks at them. That begins now, and not with the first page.
        lifecycleScope.launch { (core.state.first { it != Core.State.Starting } as? Core.State.SignedIn)?.lists?.shown?.first { it.ready } }
        val page = findViewById<View>(android.R.id.content); val until = SystemClock.uptimeMillis() + 1_000
        page.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            private var ready = false
            override fun onPreDraw(): Boolean {
                // The frame after it is there is the first one that has it.
                if (SystemClock.uptimeMillis() < until && !ready) { ready = !core.empty; return false }
                page.viewTreeObserver.removeOnPreDrawListener(this); return true
            }
        })
    }
    private companion object { const val LINK = "link"; /** Files that are shared at once. */ const val MOST = 20 }
}

val LocalWords = staticCompositionLocalOf<Words> { error("there are no words") }

/** A page. As text it survives turning the phone, and Android ending the app in the background. */
sealed interface Place : NavKey {
    data object Home : Place
    data object Archive : Place
    data class Chat(val id: Long, /** To go to in it. */ val message: Long? = null) : Place
    data class Info(val chat: Long) : Place
    /** Looks for messages in it. */
    data class Find(val chat: Long) : Place
    /** The photos, files and links in it. */
    data class Shelf(val chat: Long) : Place
    /** How its agent is set. */
    data class Agent(val chat: Long) : Place
    data class Add(val chat: Long) : Place
    /** A space, and who is in it. */
    data class Space(val id: Long) : Place
    /** Brings people into it. */
    data class Invite(val space: Long) : Place
    data object NewSpace : Place
    /** Picks a chat for what is forwarded or shared. */
    data object Pick : Place
    data object Settings : Place
    data object Me : Place
    data object Look : Place
    /** What the person is told of. */
    data object Notify : Place
    /** What loads by itself, and what is kept of it. */
    data object Data : Place
    data object Devices : Place
    data object Parts : Place

    companion object {
        private val plain = listOf(Home, Archive, Pick, Settings, Me, Look, Notify, Data, Devices, NewSpace, Parts)
        fun text(it: Place) = when (it) { is Chat -> "chat ${it.id}"; is Info -> "info ${it.chat}"; is Add -> "add ${it.chat}"; is Find -> "find ${it.chat}"; is Shelf -> "shelf ${it.chat}"; is Agent -> "agent ${it.chat}"; is Space -> "space ${it.id}"; is Invite -> "invite ${it.space}"; else -> it.toString() }
        fun of(text: String): Place? { val id = text.substringAfter(' ', "").toLongOrNull() ?: 0; return when (text.substringBefore(' ')) { "chat" -> Chat(id); "info" -> Info(id); "add" -> Add(id); "find" -> Find(id); "shelf" -> Shelf(id); "agent" -> Agent(id); "space" -> Space(id); "invite" -> Invite(id); else -> plain.find { it.toString() == text } } }
    }
}

/** The pages that lie over each other. */
@Stable class Way(first: List<Place>) {
    val places = mutableStateListOf<Place>().apply { addAll(first.ifEmpty { listOf(Place.Home) }) }
    fun go(to: Place) {
        // A chat that is open further down is the same one.
        val at = if (to is Place.Chat) places.indexOfFirst { it is Place.Chat && it.id == to.id } else places.indexOf(to)
        if (at < 0) places += to else { if (at < places.size - 1) places.removeRange(at + 1, places.size); if (places[at] != to) places[at] = to }
    }
    fun back() { if (places.size > 1) places.removeAt(places.size - 1) }
    /** Without the pages of a chat that is gone. */
    fun without(chat: Long) { places.removeAll { it.chat() == chat }; if (places.isEmpty()) places += Place.Home }
    /** The chat that the page on top is about. */
    val chat: Long? get() = places.lastOrNull()?.chat()
    private fun Place.chat() = when (this) { is Place.Chat -> this.id; is Place.Info -> this.chat; is Place.Add -> this.chat; is Place.Find -> this.chat; is Place.Shelf -> this.chat; is Place.Agent -> this.chat; else -> null }
    /** Back to the lists. */
    fun home() { if (places.size > 1) places.removeRange(1, places.size) }
    companion object { val saver = listSaver<Way, String>({ way -> way.places.map(Place::text) }, { Way(it.mapNotNull(Place::of)) }) }
}

@Composable
private fun Root(core: Core, first: Long?) {
    val state by core.state.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().background(Inline.colors.background)) {
        when (val now = state) {
            // Only a phone that can't read its keys right now gets to see this.
            Core.State.Starting -> { var long by remember { mutableStateOf(false) }; LaunchedEffect(Unit) { delay(1_500); long = true }; if (long) Spinner(Modifier.align(Alignment.Center), 24.dp, Inline.colors.quiet) }
            Core.State.SignedOut -> SignInScreen(core)
            Core.State.Nameless -> NameScreen(core)
            is Core.State.SignedIn -> Pages(core, now, first)
        }
        // Someone tapped, and the page has to come from the server first. Mostly it is there before anyone sees this.
        val waiting by core.waiting.collectAsStateWithLifecycle(); var long by remember { mutableStateOf(false) }; LaunchedEffect(waiting > 0) { long = false; if (waiting > 0) { delay(350); long = true } }
        if (waiting > 0 && long) Box(Modifier.align(Alignment.Center).size(64.dp).floating(Shapes.card), Alignment.Center) { Spinner(size = 24.dp, color = Inline.colors.quiet) }
        NoticePlace(core.notices, Modifier.align(Alignment.BottomCenter).navigationBarsPadding().imePadding().padding(horizontal = 16.dp).padding(bottom = TabBarHeight + 22.dp))
    }
}

/** As fast as a message flies: it settles without swinging. */
private val glide = spring(1f, 555f, IntOffset.VisibilityThreshold)

@Composable
private fun Pages(core: Core, inline: Core.State.SignedIn, first: Long?) {
    val way = rememberSaveable(inline.account, saver = Way.saver) { Way(listOfNotNull(Place.Home, first?.let { Place.Chat(it) })) }
    val side = if (LocalLayoutDirection.current == LayoutDirection.Rtl) -1 else 1
    // Deleted while someone is in it, or they were taken out of it. When everything is read anew it can be away for a moment.
    // Leaving the chat ends what is started for it, so what is said about it is started for all pages.
    val chat = way.chat; val words = LocalWords.current; val scope = rememberCoroutineScope()
    LaunchedEffect(chat, inline.account) {
        if (chat == null) return@LaunchedEffect
        fun gone() { scope.launch { core.notices.show(words[R.string.chat_gone]) }; way.without(chat) }
        var known = false
        inline.account.chat(chat).map { it != null }.distinctUntilChanged().collectLatest { there ->
            if (there) { known = true; return@collectLatest }
            // One that this phone doesn't know is asked for, such as one that a link leads to. After some seconds with a connection there is none.
            if (known) delay(2_000) else repeat(30) { inline.account.link.first { it == Link.Online }; delay(500) }
            gone()
        }
    }
    // Something was shared: once, also when the phone was turned since.
    val asked by core.asked.collectAsStateWithLifecycle()
    LaunchedEffect(asked) { if (asked != core.answered && core.handed != null) { core.answered = asked; way.go(Place.Pick) } }
    // Asked for from outside, such as by tapping a notification.
    val going by core.going.collectAsStateWithLifecycle()
    LaunchedEffect(going) { going?.let { core.going.value = null; way.go(it) } }
    val door by core.door.collectAsStateWithLifecycle(); var asking by remember { mutableStateOf<Door?>(null) }; val seeking = remember { arrayOfNulls<Job>(1) }
    LaunchedEffect(door) {
        val to = door ?: return@LaunchedEffect; core.door.value = null
        when (to) {
            // The newest one counts, and whoever goes somewhere else meanwhile stays there.
            is Door.Chat, is Door.Person -> { val from = way.places.last(); seeking[0]?.cancel(); seeking[0] = inline.lasting.launch { inline.soon { val place = if (to is Door.Chat) Place.Chat(to.id, to.message).takeIf { find(to.id) } else Place.Chat(direct((to as Door.Person).id)); if (way.places.last() == from) { if (place != null) way.go(place) else launch { core.notices.show(words[R.string.link_not_yours]) } } } } }
            else -> asking = to
        }
    }
    // Being in a space is seen by everyone in it, so a link alone doesn't do it.
    asking?.let { to -> Question(if (to is Door.Public) words.with(R.string.join_space, "@${to.name}") else words[R.string.join_invited], words[R.string.join_under], words[R.string.join], words[R.string.cancel], danger = false, onNo = { asking = null }) {
        asking = null; inline.lasting.launch { inline.soon { val space = try { if (to is Door.Public) joinPublic(to.name) else joinInvited((to as Door.Invited).token) } catch (no: Refusal) { if (no.passing) throw no; launch { core.notices.show(words[R.string.join_refused]) }; return@soon }; inline.lists.space.value = space.id; way.home(); launch { core.notices.show(words.with(R.string.joined, space.name)) } } }
    } }
    // The page below moves a little, too.
    val back = ContentTransform(slideInHorizontally(glide) { -side * it / 4 }, slideOutHorizontally(glide) { side * it }, targetContentZIndex = -1f)
    NavDisplay(
        backStack = way.places, onBack = { if (way.places.last() == Place.Pick) core.handed = null; way.back() },
        transitionSpec = { slideInHorizontally(glide) { side * it } togetherWith slideOutHorizontally(glide) { -side * it / 4 } }, popTransitionSpec = { back }, predictivePopTransitionSpec = { back },
        entryProvider = entryProvider {
            entry<Place.Home> { HomeScreen(core, inline, way) }
            entry<Place.Archive> { ArchiveScreen(inline, way) }
            entry<Place.Chat>(clazzContentKey = { "chat ${it.id}" }) { ChatScreen(core, inline, it.id, it.message, way) }
            entry<Place.Info> { InfoScreen(inline, it.chat, way) }
            entry<Place.Add> { AddScreen(inline, Into.Thread(it.chat), way) }
            entry<Place.Space> { SpaceScreen(inline, it.id, way) }
            entry<Place.Invite> { AddScreen(inline, Into.Space(it.space), way) }
            entry<Place.NewSpace> { NewSpaceScreen(inline, way) }
            entry<Place.Find> { FindScreen(inline, it.chat, way) }
            entry<Place.Shelf> { ShelfScreen(core, inline, it.chat, way) }
            entry<Place.Agent> { AgentScreen(core, inline, it.chat, way) }
            entry<Place.Pick> { PickScreen(core, inline, way) }
            entry<Place.Settings> { SettingsScreen(core, inline, way) }
            entry<Place.Me> { MeScreen(core, inline, way) }
            entry<Place.Look> { LookScreen(core, way) }
            entry<Place.Notify> { NotifyScreen(core, inline, way) }
            entry<Place.Data> { DataScreen(core, way) }
            entry<Place.Devices> { DevicesScreen(core, inline, way) }
            entry<Place.Parts> { parts?.invoke(way::back) }
        },
    )
}
