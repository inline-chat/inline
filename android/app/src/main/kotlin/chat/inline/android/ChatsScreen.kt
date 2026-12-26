package chat.inline.android

import android.content.Context
import android.icu.text.BreakIterator
import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.Account
import chat.inline.core.data.Listed
import chat.inline.core.engine.Link
import chat.inline.protocol.User
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

@Composable
fun words(): Words {
    val resources = LocalResources.current; val context = LocalContext.current
    return remember(resources) {
        Words(resources.getString(R.string.sending), resources.getString(R.string.not_sent), resources.getString(R.string.photo), resources.getString(R.string.video), resources.getString(R.string.voice), resources.getString(R.string.file), resources.getString(R.string.unknown_content), resources.getString(R.string.nobody)) { time(context, it) }
    }
}

private fun time(context: Context, seconds: Long): String {
    val at = seconds * 1000
    return DateUtils.formatDateTime(context, at, if (DateUtils.isToday(at)) DateUtils.FORMAT_SHOW_TIME else DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_ALL or DateUtils.FORMAT_SHOW_TIME)
}

fun User.fullName() = listOfNotNull(first_name, last_name).joinToString(" ").ifBlank { username ?: "" }

@Composable
fun Listed.title(): String = (person?.fullName() ?: chat.title).ifBlank { stringResource(R.string.untitled) }

/** The connection's state in words, or null when there is nothing to say. */
@Composable
fun linkText(account: Account): String? {
    val link by account.link.collectAsStateWithLifecycle()
    return when (link) { Link.Online, Link.Refused -> null; Link.Connecting -> stringResource(R.string.connecting); Link.Waiting -> stringResource(R.string.offline) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatsScreen(core: Core, account: Account, all: StateFlow<List<Listed>>, onOpen: (Long) -> Unit) {
    val chats by all.collectAsStateWithLifecycle(); val list = rememberLazyListState(); val words = words(); val scope = rememberCoroutineScope()
    // Someone at the top stays there when another chat moves up. Before the new list is laid out, or it has moved already.
    val top = chats.firstOrNull()?.chat?.id; val before = remember { longArrayOf(0) }
    SideEffect { if (top != null && top != before[0]) { if (list.firstVisibleItemIndex == 0 && list.firstVisibleItemScrollOffset == 0) list.requestScrollToItem(0); before[0] = top } }
    Scaffold(topBar = {
        TopAppBar(title = { Text(linkText(account) ?: stringResource(R.string.app_name)) }, actions = { TextButton({ scope.launch { core.signOut() } }) { Text(stringResource(R.string.sign_out)) } })
    }) { padding ->
        LazyColumn(Modifier.fillMaxSize(), list, contentPadding = padding) { items(chats, key = { it.chat.id }) { ChatLine(it, words) { onOpen(it.chat.id) } } }
    }
}

/** An emoji can be several characters long. */
private fun firstLetter(title: String): String = BreakIterator.getCharacterInstance().run { setText(title); title.substring(0, next().coerceAtLeast(0)) }.uppercase()

@Composable
private fun ChatLine(item: Listed, words: Words, onClick: () -> Unit) {
    val title = item.title(); val colors = MaterialTheme.colorScheme; val unread = item.dialog.unread_count ?: 0
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 10.dp), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        Box(Modifier.size(44.dp).background(colors.surfaceVariant, CircleShape), Alignment.Center) { Text(item.chat.emoji?.ifEmpty { null } ?: firstLetter(title), color = colors.primary, fontWeight = FontWeight.SemiBold) }
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(item.newest?.let { preview(it, words) }.orEmpty(), color = colors.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Column(horizontalAlignment = Alignment.End) {
            item.newest?.let { Text(words.time(it.date), color = colors.onSurfaceVariant, style = MaterialTheme.typography.labelSmall) }
            if (unread > 0 || item.dialog.unread_mark == true) Text(if (unread > 0) "$unread" else "•", Modifier.padding(top = 4.dp).background(colors.primary, CircleShape).padding(horizontal = 7.dp, vertical = 1.dp), color = colors.onPrimary, style = MaterialTheme.typography.labelSmall)
        }
    }
}
