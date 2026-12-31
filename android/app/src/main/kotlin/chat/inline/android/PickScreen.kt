package chat.inline.android

import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.engine.ConnectionLost
import chat.inline.ui.Empty
import chat.inline.ui.FaceRow
import chat.inline.ui.Foot
import chat.inline.ui.HideKeyboard
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.MainButton
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.SearchField
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** Messages that go on to another chat. [say]: what they are, in one line. */
class Forward(val from: Long, val ids: List<Long>, val say: String)
/** What goes to a chat that is still to be picked: messages, or what another app shares. */
class Handed(val text: String = "", val files: List<Uri> = emptyList(), val forward: Forward? = null)

/** Picks a chat. What goes there is added to what is being written in it, and nothing is sent by itself. */
@Composable
fun PickScreen(core: Core, inline: Core.State.SignedIn, way: Way) {
    val words = LocalWords.current; val shown by inline.lists.shown.collectAsStateWithLifecycle(); var query by rememberSaveable { mutableStateOf("") }
    // Something else can be shared while this is open.
    val turn by core.asked.collectAsStateWithLifecycle(); val what = remember(turn) { core.handed }
    // The app was closed in between, and what it was about is gone.
    LaunchedEffect(what) { if (what == null) way.back() }
    // Messages can go to several at once, and then they go right away. With one, something can still be written to them.
    val on = what?.forward; val chosen = remember(what) { mutableStateListOf<Long>() }; var many by remember(what) { mutableStateOf(false) }; BackHandler(many) { many = false; chosen.clear() }
    fun turn(chat: Long) { if (!chosen.remove(chat)) { if (chosen.size < MOST_CHATS) chosen += chat else inline.lasting.launch { core.notices.show(words.count(R.plurals.chats_at_once, MOST_CHATS)) } } }
    fun send() {
        if (on == null || chosen.isEmpty() || core.handed !== what) return; val to = chosen.toList(); core.handed = null; way.back()
        inline.lasting.launch { var done = 0; for (chat in to) try { inline.account.forward(on.from, on.ids, chat); done++ } catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { core.notices.show(words[if (trouble is ConnectionLost) R.string.no_connection else R.string.refused]); break }; if (done == to.size) core.notices.show(words.count(R.plurals.forwarded_to, done)) }
    }
    val asked = query.trim(); val lines = remember(asked, shown.lines) { if (asked.isEmpty()) shown.lines.filterNot { it.archived } else find(asked, shown.lines) }
    Screen(bottom = { Foot(Inline.colors.background); if (chosen.isNotEmpty()) MainButton(words.count(R.plurals.forward_to_chats, chosen.size), Modifier.align(Alignment.BottomCenter).navigationBarsPadding().imePadding().padding(16.dp).fillMaxWidth()) { send() } }, bar = { RoundButton(Icons.Close, words[R.string.cancel]) { core.handed = null; way.back() }; SearchField(query, { query = it }, words[if (what?.forward != null) R.string.forward_to else R.string.share_to], words[R.string.clear], Modifier.weight(1f)); if (on != null) RoundButton(Icons.Select, words[R.string.pick], color = if (many) Inline.colors.accent else Inline.colors.text) { many = !many; if (!many) chosen.clear() } }) { room ->
        if (shown.ready && lines.isEmpty()) return@Screen Empty(Icons.Search, words[R.string.nothing_found], Modifier.fillMaxSize().imePadding())
        val list = rememberLazyListState(); HideKeyboard(list)
        LazyColumn(Modifier.fillMaxSize().imePadding(), list, contentPadding = room) {
            itemsIndexed(lines, key = { _, it -> it.id }) { i, line -> FaceRow(line.face, line.title, under = line.text, line = i < lines.size - 1, onLong = if (on == null || many) null else { { many = true; turn(line.id) } }, onTap = if (many) { { turn(line.id) } } else { { /* Once, also for two quick taps. */ if (what != null && core.handed === what) { core.handTo(line.id, what); way.back(); way.go(Place.Chat(line.id)) } } }, end = { if (many) Mark(line.id in chosen, words) }) }
        }
    }
}

/** Whether one of many is picked. */
@Composable
private fun Mark(on: Boolean, words: Words) = Box(Modifier.size(24.dp).background(if (on) Inline.colors.accent else Color.Transparent, CircleShape).border(1.5.dp, if (on) Inline.colors.accent else Inline.colors.faint, CircleShape).semantics { if (on) contentDescription = words[R.string.picked_one] }, Alignment.Center) { if (on) Icon(Icons.Check, null, size = 15.dp, color = Color.White) }

/** Chats that something goes to at once. */
private const val MOST_CHATS = 20
