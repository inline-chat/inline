package chat.inline.android

import android.content.Context
import android.graphics.Paint
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import chat.inline.core.data.acks
import chat.inline.protocol.Message
import chat.inline.protocol.Reaction
import chat.inline.protocol.User
import chat.inline.ui.Empty
import chat.inline.ui.FaceRow
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.OnSheet
import chat.inline.ui.Scrim
import chat.inline.ui.SearchField
import chat.inline.ui.Text
import chat.inline.ui.Type
import chat.inline.ui.tap
import kotlin.math.max
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Comes up from the lower edge over what is there, and goes when it is pulled down or something beside it is touched. */
@Composable
fun Sheet(onClosed: () -> Unit, content: @Composable ColumnScope.(close: () -> Unit) -> Unit) {
    val shown = remember { Animatable(0f) }; var closing by remember { mutableStateOf(false) }; var pull by remember { mutableFloatStateOf(0f) }; val scope = rememberCoroutineScope(); val far = with(LocalDensity.current) { 70.dp.toPx() }
    LaunchedEffect(closing) { if (!closing) shown.animateTo(1f, spring(0.92f, 520f)) else { shown.animateTo(0f, spring(1f, 900f)); onClosed() } }
    BackHandler { closing = true }
    Box(Modifier.fillMaxSize()) {
        Scrim({ shown.value.coerceIn(0f, 1f) }) { closing = true }
        Column(
            Modifier.align(Alignment.BottomCenter).statusBarsPadding().padding(top = 8.dp).widthIn(max = 560.dp).fillMaxWidth().graphicsLayer { translationY = max(0f, (1 - shown.value) * size.height) + pull }
                .background(if (Inline.colors.dark) Inline.colors.card else Inline.colors.background, RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)).pointerInput(Unit) {}.imePadding().navigationBarsPadding(),
        ) {
            Box(Modifier.fillMaxWidth().height(24.dp).draggable(rememberDraggableState { pull = max(0f, pull + it) }, Orientation.Vertical, onDragStopped = { speed -> if (pull > far || speed > 1_500) closing = true else scope.launch { Animatable(pull).animateTo(0f, spring(1f, 700f)) { pull = value } } }), Alignment.Center) {
                Box(Modifier.size(36.dp, 5.dp).background(Inline.colors.faint, CircleShape))
            }
            OnSheet { content { closing = true } }
        }
    }
}

/** What lies over the page has nothing to write in, so the keyboard goes. */
@Composable
internal fun WithoutKeyboard() { val focus = LocalFocusManager.current; val keyboard = LocalSoftwareKeyboardController.current; LaunchedEffect(Unit) { focus.clearFocus(); keyboard?.hide() } }

/** Who has seen to a message, and who answered it with which emoji, the last one first. A tap goes to them. */
@Composable
internal fun Reactions(message: Message, inline: Core.State.SignedIn, onPerson: (Long) -> Unit, onClosed: () -> Unit) = Sheet(onClosed) { close ->
    // An ack stands here without an emoji.
    val all = remember(message) { message.acks.map { Reaction(user_id = it.user_id, date = Long.MAX_VALUE) } + message.reactions?.reactions.orEmpty() }
    val words = LocalWords.current; val names by produceState(emptyMap<Long, User>(), all) { inline.account.people.collect { value = inline.account.users(all.mapTo(HashSet()) { it.user_id }) } }; val sorted = remember(all) { all.sortedByDescending { it.date } }
    Text(words[if (message.reactions?.reactions.isNullOrEmpty()) R.string.acks else R.string.reactions], Modifier.padding(start = 20.dp, bottom = 6.dp).semantics { heading() }, Type.title)
    LazyColumn(Modifier.fillMaxWidth().heightIn(max = 420.dp)) {
        itemsIndexed(sorted, key = { _, it -> "${it.user_id} ${it.emoji}" }) { i, one -> val person = names[one.user_id]
            FaceRow(person?.face() ?: Unknown, words.name(person), side = 20.dp, line = i < sorted.size - 1, onTap = { close(); onPerson(one.user_id) }) { if (one.emoji.isEmpty()) Icon(Icons.Check, words[R.string.ack], color = Inline.colors.accent) else Text(one.emoji, style = Type.title.copy(fontSize = 24.sp, lineHeight = 30.sp)) }
        }
    }
}

/** The emoji that the phone can draw, and what they are called in English. */
class Emoji(private val context: Context) {
    /** [toned]: one that is there also in another color of skin. */
    class One(val sign: String, val words: String) { val toned = "skin tone" in words }
    private val kept by lazy { context.getSharedPreferences("emoji", Context.MODE_PRIVATE) }
    @Volatile private var all: List<One>? = null
    suspend fun all(): List<One> = all ?: withContext(Dispatchers.IO) {
        // An older phone doesn't have the newest ones, and shows a box instead.
        val paint = Paint(); context.assets.open("emoji.txt").bufferedReader().useLines { lines -> lines.mapNotNull { line -> val at = line.indexOf('\t'); if (at <= 0) null else One(line.substring(0, at), line.substring(at + 1)) }.filter { paint.hasGlyph(it.sign) }.toList() }
    }.also { all = it }
    /** The ones that the person took last, the latest first. */
    suspend fun last(): List<String> = withContext(Dispatchers.IO) { kept.getString("last", null)?.split(' ')?.filter { it.isNotEmpty() }.orEmpty() }
    suspend fun took(sign: String) { val new = (listOf(sign) + last().filterNot { it == sign }).take(MOST); withContext(Dispatchers.IO) { kept.edit { putString("last", new.joinToString(" ")) } } }

    companion object {
        private const val MOST = 32
        /** Those that have each of the words at the beginning of one of theirs. */
        fun find(asked: String, all: List<One>): List<One> {
            val parts = asked.lowercase().split(Regex("[\\s,_:-]+")).filter { it.isNotEmpty() }; if (parts.isEmpty()) return all
            val toned = parts.any { it == "skin" || it == "tone" }; return all.filter { one -> val words = " ${one.words}"; (toned || !one.toned) && parts.all { " $it" in words } }.sortedByDescending { one -> parts.any { one.words.startsWith(it) } }
        }
    }
}

/** Every emoji, to pick one. */
@Composable
internal fun EmojiSheet(core: Core, onPick: (String) -> Unit, onClosed: () -> Unit) = Sheet(onClosed) { close ->
    val words = LocalWords.current; var query by remember { mutableStateOf("") }; val scope = rememberCoroutineScope()
    val all by produceState(emptyList<Emoji.One>()) { value = core.emoji.all() }; val last by produceState(emptyList<String>()) { value = core.emoji.last() }
    val shown = remember(query, all, last) { if (query.isBlank()) (last + all.filterNot { it.toned }.map { it.sign }).distinct() else Emoji.find(query, all).map { it.sign } }
    SearchField(query, { query = it }, words[R.string.find_emoji], words[R.string.clear], Modifier.padding(horizontal = 14.dp))
    Box(Modifier.fillMaxWidth().height(330.dp)) {
        if (shown.isEmpty() && all.isNotEmpty()) Empty(Icons.Smile, words[R.string.nothing_found], Modifier.fillMaxSize())
        LazyVerticalGrid(GridCells.Adaptive(46.dp), Modifier.fillMaxSize().padding(horizontal = 10.dp, vertical = 8.dp)) {
            items(shown, key = { it }) { sign -> Box(Modifier.height(46.dp).tap(CircleShape) { scope.launch { core.emoji.took(sign) }; close(); onPick(sign) }, Alignment.Center) { Text(sign, style = Type.title.copy(fontSize = 27.sp, lineHeight = 34.sp)) } }
        }
    }
}
