package chat.inline.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import chat.inline.ui.ActionTile
import chat.inline.ui.Avatar
import chat.inline.ui.Badge
import chat.inline.ui.Card
import chat.inline.ui.CardRow
import chat.inline.ui.Choice
import chat.inline.ui.ChoiceRow
import chat.inline.ui.Choices
import chat.inline.ui.Face
import chat.inline.ui.FaceRow
import chat.inline.ui.FormField
import chat.inline.ui.Icon
import chat.inline.ui.IconTile
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.InlineTheme
import chat.inline.ui.MainButton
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
import chat.inline.ui.SwitchRow
import chat.inline.ui.Tab
import chat.inline.ui.TabBar
import chat.inline.ui.Text
import chat.inline.ui.TextButton
import chat.inline.ui.Tile
import chat.inline.ui.TitleBar
import chat.inline.ui.Type

/** Every part there is, in the look that is on or in the other one. */
@Composable
fun PartsScreen(onBack: () -> Unit) {
    val now = Inline.colors.dark; var dark by remember { mutableStateOf(now) }
    InlineTheme(dark) {
        Screen(background = Inline.colors.ground, bar = { TitleBar("Parts", "Back", onBack) { RoundButton(Icons.Look, "The other look") { dark = !dark } } }) { room ->
            Column(Modifier.fillMaxSize().imePadding().verticalScroll(rememberScrollState()).padding(room).padding(bottom = 32.dp), Arrangement.spacedBy(22.dp)) { Words(); Swatches(); Buttons(); Faces(); Rows(); Fields(); Menus(); AllIcons() }
        }
    }
}

@Composable
private fun Part(title: String, content: @Composable ColumnScope.() -> Unit) = Card(title = title) { Column(Modifier.fillMaxWidth().padding(16.dp), Arrangement.spacedBy(12.dp), content = content) }

@Composable
private fun Words() = Part("Type") {
    Text("Large 28", style = Type.large); Text("Title 20", style = Type.title); Text("Name 16", style = Type.name); Text("Body 16. The quick brown fox jumps over the lazy dog. سلام، خوبی؟ こんにちは")
    Text("Small 14, quiet", style = Type.small, color = Inline.colors.quiet); Text("Tiny 12, faint", style = Type.tiny, color = Inline.colors.faint)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Swatches() = Part("Colors") {
    val c = Inline.colors
    FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        for ((name, color) in listOf("accent" to c.accent, "danger" to c.danger, "background" to c.background, "ground" to c.ground, "card" to c.card, "text" to c.text, "quiet" to c.quiet, "faint" to c.faint, "line" to c.line, "fill" to c.fill, "raised" to c.raised, "incoming" to c.incoming.first, "outgoing" to c.outgoing.first, "failed" to c.failed))
            Column(horizontalAlignment = Alignment.CenterHorizontally) { Box(Modifier.size(56.dp, 40.dp).background(c.line, Shapes.button).padding(1.dp).background(color, Shapes.button)); Text(name, style = Type.tiny, color = c.quiet) }
    }
}

@Composable
private fun Buttons() = Part("Buttons") {
    var busy by remember { mutableStateOf(false) }
    MainButton("Main", Modifier.fillMaxWidth(), busy = busy) { busy = !busy }; MainButton("Main, not ready", Modifier.fillMaxWidth(), enabled = false) {}
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) { TextButton("Text") {}; RoundButton(Icons.Back, "Back") {}; RoundButton(Icons.Down, "Down", size = 42.dp) {}; Badge(3); Badge(128); Spinner() }
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) { ActionTile(Icons.Mute, "Mute", Modifier.weight(1f)) {}; ActionTile(Icons.Follow, "Follow", Modifier.weight(1f)) {}; ActionTile(Icons.Person, "Add", Modifier.weight(1f)) {} }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Faces() = Part("Faces") {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (name in listOf("Sara", "Daniel", "Niloofar", "Kenji", "Mia", "Omar", "Lena", "Theo", "نیلوفر", "健")) Avatar(Face.person(name, "", ""), 44.dp)
        for ((sign, name) in listOf("🚀" to "Launch", "🎨" to "Design", "" to "No emoji", "🐛" to "Bugs")) Avatar(Face.thread(sign, name), 44.dp)
        Avatar(Face.space("Inline"), 44.dp); Avatar(Face.person("Sara", "", ""), 72.dp); Avatar(Face.person("Sara", "", ""), 28.dp)
    }
}

@Composable
private fun Rows() {
    var on by remember { mutableStateOf(true) }; var chosen by remember { mutableIntStateOf(0) }
    Card(title = "Rows", note = "A note under a card says what it is for.") {
        CardRow("Appearance", icon = { IconTile(Icons.Look, Tile.Indigo) }, value = "Dark", more = true) {}; CardRow("Two lines", icon = { IconTile(Icons.Device, Tile.Blue) }, under = "What is known about it") {}
        SwitchRow("Switch", on, icon = { IconTile(Icons.Bell, Tile.Red) }) { on = it }; ChoiceRow("First", chosen == 0, false) { chosen = 0 }; ChoiceRow("Second", chosen == 1, true) { chosen = 1 }
    }
    Column(Modifier.background(Inline.colors.background)) {
        SectionTitle("Swipe these")
        SwipeRow(Swipe(Icons.Unread, "Read", Tile.Blue) {}, Swipe(Icons.Archive, "Archive", Tile.Red) {}) { FaceRow(Face.thread("🚀", "Launch"), "Launch", under = "Both sides", onTap = {}) }
        SwipeRow(null, Swipe(Icons.Close, "Close", Tile.Grey) {}) { FaceRow(Face.person("Sara", "", ""), "Sara", under = "Only from the right", line = false, onTap = {}) }
    }
}

@Composable
private fun Fields() = Part("Fields") {
    var text by remember { mutableStateOf("") }; var search by remember { mutableStateOf("") }
    Row { SearchField(search, { search = it }, "Search", "Clear", Modifier.weight(1f)) }; FormField(text, { text = it }, "Your email"); FormField("wrong", {}, "Your email", wrong = true)
}

@Composable
private fun Menus() = Part("Menus") {
    var open by remember { mutableStateOf(false) }; var asking by remember { mutableStateOf(false) }; var tab by remember { mutableIntStateOf(0) }
    val choices = listOf(Choice("Reply", Icons.Reply) {}, Choice("Copy", Icons.Copy) {}, Choice("Chosen", Icons.Home, chosen = true) {}, Choice("Delete", Icons.Trash, danger = true, apart = true) {})
    Choices(choices, Modifier.heightIn(max = 400.dp)) {}
    Row { Box { TextButton("Open the menu") { open = true }; Menu(open, { open = false }, choices) }; TextButton("Ask") { asking = true } }
    if (asking) Question("Delete this thread for everyone?", "All its messages and any reply threads are deleted. This can’t be undone.", "Delete", "Cancel", onNo = { asking = false }) { asking = false }
    Box(Modifier.fillMaxWidth().height(140.dp)) { TabBar(listOf(Tab(Icons.Chats, "All Chats"), Tab(Icons.Open, "Open", 4), Tab(Icons.Search, "Search")), tab, Icons.Compose, "New", {}) { tab = it } }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AllIcons() = Part("Icons") { FlowRow(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) { for (icon in Icons.entries) Icon(icon, icon.name, size = 24.dp) } }
