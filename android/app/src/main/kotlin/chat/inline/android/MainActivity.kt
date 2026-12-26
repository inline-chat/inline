package chat.inline.android

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.background
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.lifecycleScope
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.ui.NavDisplay
import chat.inline.timeline.ListKind
import chat.inline.timeline.Look
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val core = (application as InlineApp).core
        // For scripts: opens the made-up account if there is no other, a chat in it and one of the lists. Does nothing in release builds.
        if (savedInstanceState == null && demo != null && intent.getBooleanExtra("demo", false)) lifecycleScope.launch { demo?.invoke(core) }
        val first = if (demo != null) intent.getLongExtra("chat", 0).takeIf { it != 0L } else null
        val kind = intent.getStringExtra("list")?.let { name -> ListKind.entries.find { it.name == name } } ?: ListKind.Drawn
        setContent { Theme { Root(core, first, kind) } }
    }
}

private data object ChatsKey : NavKey
private data class ChatKey(val id: Long) : NavKey

@Composable
private fun Root(core: Core, first: Long?, firstKind: ListKind) {
    val state by core.state.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
        when (val now = state) {
            Core.State.Starting -> Unit
            Core.State.SignedOut -> SignInScreen(core)
            Core.State.Nameless -> NameScreen(core)
            is Core.State.SignedIn -> SignedIn(core, now, first, firstKind)
        }
    }
}

@Composable
private fun SignedIn(core: Core, state: Core.State.SignedIn, first: Long?, firstKind: ListKind) {
    val account = state.account
    // Survives turning the phone, and Android ending the app in the background.
    var open by rememberSaveable(account) { mutableStateOf(first) }
    var kind by rememberSaveable { mutableStateOf(firstKind) }
    val keys = remember(open) { listOfNotNull(ChatsKey, open?.let(::ChatKey)) }
    NavDisplay(
        backStack = keys,
        onBack = { open = null },
        entryProvider = entryProvider {
            entry<ChatsKey> { ChatsScreen(core, account, state.chats) { open = it } }
            entry<ChatKey> { ChatScreen(account, it.id, kind, { new -> kind = new }) { open = null } }
        },
    )
}

@Composable
private fun Theme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme(); val look = look(dark)
    val background = Color(look.background); val surface = Color(look.incoming); val text = Color(look.text); val quiet = Color(look.quiet); val accent = Color(look.name)
    val scheme = if (dark) darkColorScheme(primary = accent, background = background, surface = background, surfaceContainer = surface, surfaceVariant = surface, onBackground = text, onSurface = text, onSurfaceVariant = quiet, onPrimary = background)
    else lightColorScheme(primary = accent, background = background, surface = background, surfaceContainer = surface, surfaceVariant = surface, onBackground = text, onSurface = text, onSurfaceVariant = quiet)
    MaterialTheme(scheme, content = content)
}

fun look(dark: Boolean) = if (dark) Look.Dark else Look.Light
