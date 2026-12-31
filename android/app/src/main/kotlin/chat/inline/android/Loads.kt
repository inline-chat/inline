package chat.inline.android

import android.content.Context
import android.content.SharedPreferences
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.ChoiceRow
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Question
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.withContext
import java.io.File

/** What comes to the phone before anyone taps on it: what is small enough for the network that is there. Photos always do. */
class Loads(private val context: Context, private val kept: () -> SharedPreferences) {
    enum class When { Always, Free, Never }
    val chosen by lazy { MutableStateFlow(When.entries.find { it.name == kept().getString(KEY, null) } ?: When.Always) }
    fun choose(new: When) { chosen.value = new; kept().edit { putString(KEY, new.name) } }

    internal fun may(thing: Thing): Boolean {
        val media = thing.message.media; val size = media?.video?.video?.size ?: media?.voice?.voice?.size ?: media?.document?.document?.size ?: 0
        val manager = context.getSystemService(ConnectivityManager::class.java)
        // Some phones with Android 11 say now and then that the app isn't itself.
        val now = try { manager.getNetworkCapabilities(manager.activeNetwork) } catch (_: SecurityException) { null } ?: return false
        return size in 1..most(thing.kind, chosen.value, now.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED), now.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_ROAMING))
    }

    companion object {
        private const val KEY = "loads"; private const val MB = 1_000_000
        /** Bytes. [free]: nobody pays for each of them. [home]: not in another country. A voice message is there to be heard at once, and small. */
        internal fun most(kind: Thing.Kind, chosen: When, free: Boolean, home: Boolean): Int = when {
            chosen == When.Never -> 0
            free -> when (kind) { Thing.Kind.Video -> 25 * MB; Thing.Kind.Voice, Thing.Kind.Other -> 10 * MB }
            !home -> if (kind == Thing.Kind.Voice) MB / 10 else 0
            kind == Thing.Kind.Voice -> 10 * MB
            chosen == When.Free -> 0
            else -> if (kind == Thing.Kind.Video) 10 * MB else MB
        }
    }
}

/** What loads by itself, and how much of it is on the phone. */
@Composable
fun DataScreen(core: Core, way: Way) {
    val words = LocalWords.current; val chosen by core.loads.chosen.collectAsStateWithLifecycle(); var turn by remember { mutableIntStateOf(0) }; var size by remember { mutableStateOf<Long?>(null) }; var sure by remember { mutableStateOf(false) }
    LaunchedEffect(turn) { size = withContext(Dispatchers.IO) { core.stored() } }
    Cards(words[R.string.data], way::back) {
        val all = listOf(Loads.When.Always to R.string.loads_always, Loads.When.Free to R.string.loads_free, Loads.When.Never to R.string.loads_never)
        Card(title = words[R.string.loads], note = words[R.string.loads_under]) { all.forEachIndexed { i, (one, name) -> ChoiceRow(words[name], chosen == one, i == all.size - 1) { core.loads.choose(one) } } }
        Card(title = words[R.string.this_phone], note = words[R.string.stored_under]) {
            CardRow(words[R.string.stored], value = size?.let(words::size) ?: "")
            CardRow(words[R.string.clear_stored], icon = { Icon(Icons.Trash, null, color = Inline.colors.accent) }, color = Inline.colors.accent, enabled = (size ?: 0) > 0, last = true, onTap = { sure = true })
        }
    }
    if (sure) Question(words[R.string.clear_stored_question], words[R.string.clear_stored_question_under], words[R.string.clear_stored], words[R.string.cancel], danger = false, onNo = { sure = false }) { sure = false; core.clearStored { turn++ } }
}

/** Bytes. */
internal fun File.whole(): Long = walkBottomUp().filter { it.isFile }.sumOf { it.length() }
