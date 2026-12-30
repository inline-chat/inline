package chat.inline.android

import android.net.Uri
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.ui.Empty
import chat.inline.ui.FaceRow
import chat.inline.ui.HideKeyboard
import chat.inline.ui.Icons
import chat.inline.ui.RoundButton
import chat.inline.ui.Screen
import chat.inline.ui.SearchField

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
    val asked = query.trim(); val lines = remember(asked, shown.lines) { if (asked.isEmpty()) shown.lines.filterNot { it.archived } else find(asked, shown.lines) }
    Screen(bar = { RoundButton(Icons.Close, words[R.string.cancel]) { core.handed = null; way.back() }; SearchField(query, { query = it }, words[if (what?.forward != null) R.string.forward_to else R.string.share_to], words[R.string.clear], Modifier.weight(1f)) }) { room ->
        if (shown.ready && lines.isEmpty()) return@Screen Empty(Icons.Search, words[R.string.nothing_found], Modifier.fillMaxSize().imePadding())
        val list = rememberLazyListState(); HideKeyboard(list)
        LazyColumn(Modifier.fillMaxSize().imePadding(), list, contentPadding = room) {
            itemsIndexed(lines, key = { _, it -> it.id }) { i, line -> FaceRow(line.face, line.title, under = line.text, line = i < lines.size - 1, onTap = { /* Once, also for two quick taps. */ if (what != null && core.handed === what) { core.handTo(line.id, what); way.back(); way.go(Place.Chat(line.id)) } }) }
        }
    }
}
