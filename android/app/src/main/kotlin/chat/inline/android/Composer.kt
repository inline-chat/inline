package chat.inline.android

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toSize
import chat.inline.protocol.Message
import chat.inline.timeline.Sent
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Shapes
import chat.inline.ui.Text
import chat.inline.ui.Type
import chat.inline.ui.floating
import chat.inline.ui.tap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** What is being written in a chat: a new message, an answer to one, or another text for one that is there. */
@Stable class Writing(text: String) {
    var value by mutableStateOf(TextFieldValue(text, TextRange(text.length))); private set
    val text get() = value.text
    /** Someone wrote here since the chat was opened. */
    var touched = false; private set
    var answering by mutableStateOf<Message?>(null); private set
    var editing by mutableStateOf<Message?>(null); private set
    /** What was begun before the edit. */
    private var aside = ""
    /** Goes up when the keyboard is wanted. */
    var wanted by mutableIntStateOf(0); private set

    // Where it is, for the message that flies out of it. In pixels of the window.
    var field: Rect? = null; var room = Rect.Zero
    /** It was sent as [sent], and is still in the field. When the phone is turned just then, it doesn't come back. */
    private var going: Any? = null; private var sent = ""

    fun write(new: TextFieldValue) { if (new.text != value.text) touched = true; value = new }
    private fun put(text: String) { value = TextFieldValue(text, TextRange(text.length)) }
    fun reply(to: Message) { if (editing != null) stop(); answering = to; wanted++ }
    fun edit(message: Message) { if (editing == null) aside = left(); answering = null; editing = message; put(Source.of(message)); wanted++ }
    /** An edit that came to nothing: its words come back, unless something else is being written by now. */
    fun again(message: Message, text: String) { if (editing != null || answering != null || this.text.isNotBlank()) return; val was = wanted; edit(message); put(text); wanted = was }
    /** Without the answer or the edit. */
    fun stop() { answering = null; if (editing != null) { editing = null; put(aside); aside = "" } }

    private fun left() = if (going != null) text.removePrefix(sent) else text
    /** What to keep for the next time. */
    fun draft() = if (editing != null) aside else left()

    /** Starts to send. The words stay in the field until the list takes them from there. Null: there is nothing to send, or it is on its way. */
    internal fun go(): (() -> Unit)? {
        if (text.isBlank() || going != null) return null
        val now = Any(); going = now; sent = text
        // Of this one only: the next can be on its way when this runs for the second time.
        return { if (going === now) { put(left()); going = null; answering = null } }.also { taken = it }
    }
    internal fun stay() { going = null }
    private var taken: () -> Unit = {}
    /** The list shows it now. */
    fun take(): Sent? { taken(); return field?.let { Sent(it, room) } }

    /** With the message that is answered or edited, for when the phone is turned or the person comes back to the chat. */
    private fun all(): List<Any> {
        // The field shows only its beginning.
        val answered = answering?.takeIf { going == null }?.let { it.copy(message = it.message?.take(200), entities = null, block_content = null) }; val about = editing ?: answered ?: return listOf(draft())
        return listOf(draft(), about.encode(), editing != null, text)
    }

    companion object {
        val saver = listSaver<Writing, Any>({ it.all() }) { all ->
            Writing(all[0] as String).apply {
                val about = all.getOrNull(1)?.let { Message.ADAPTER.decode(it as ByteArray) } ?: return@apply
                if (all[2] as Boolean) { edit(about); put(all[3] as String) } else reply(about)
                // The keyboard comes only when it is asked for.
                wanted = 0
            }
        }
    }
}

@Composable
fun rememberWriting(chat: Long, drafts: Drafts): Writing = rememberSaveable(chat, saver = Writing.saver) { Writing(drafts.all.value[chat] ?: "") }

@Composable
fun Composer(writing: Writing, modifier: Modifier, /** The keyboard comes by itself. */ focus: Boolean, send: suspend (String, Long?, Message?) -> Unit) {
    val words = LocalWords.current; val colors = Inline.colors; val scope = rememberCoroutineScope(); val focuser = remember { FocusRequester() }; val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(writing.wanted, focus) { if (writing.wanted > 0 || focus) { focuser.requestFocus(); keyboard?.show() } }
    fun send() {
        val text = writing.text.trim(); val edited = writing.editing
        if (edited != null) { if (text.isEmpty()) return; writing.stop(); if (text != Source.of(edited).trim()) scope.launch(start = CoroutineStart.UNDISPATCHED) { send(text, null, edited) }; return }
        val reply = writing.answering?.id; val clear = writing.go() ?: return
        // Without a list that takes them, the words go when they are in the database. If the phone is full, they just stay.
        // Undispatched: it is on its way there before this screen can go away.
        scope.launch(start = CoroutineStart.UNDISPATCHED) { try { send(text, reply, null); delay(100); clear() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { writing.stay() } }
    }
    Row(modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp)) {
        Column(Modifier.weight(1f).floating(Shapes.field).onGloballyPositioned { writing.field = it.boundsInWindow() }) {
            val about = writing.editing ?: writing.answering; var last by remember { mutableStateOf(about) }; if (about != null) last = about
            AnimatedVisibility(about != null, enter = expandVertically(spring(1f, 700f, IntSize.VisibilityThreshold)) + fadeIn(), exit = shrinkVertically(spring(1f, 900f, IntSize.VisibilityThreshold)) + fadeOut()) { last?.let { About(it, writing.editing != null, words, writing::stop) } }
            Row(verticalAlignment = Alignment.Bottom) {
                Box(Modifier.weight(1f).heightIn(max = 230.dp).padding(start = 16.dp, end = 4.dp, top = 10.dp, bottom = 11.dp), Alignment.CenterStart) {
                    if (writing.text.isEmpty()) Text(words[R.string.message], color = colors.quiet.copy(alpha = 0.45f), lines = 1)
                    BasicTextField(
                        writing.value, writing::write, Modifier.fillMaxWidth().focusRequester(focuser).onGloballyPositioned { writing.room = Rect(it.positionInWindow(), it.size.toSize()) }.semantics { contentDescription = words[R.string.message] },
                        textStyle = Type.body.copy(color = colors.text), cursorBrush = SolidColor(colors.accent), keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    )
                }
                AnimatedVisibility(writing.text.isNotBlank(), enter = scaleIn(spring(0.75f, 900f), 0.4f) + fadeIn(spring(1f, 1400f)), exit = scaleOut(spring(1f, 1800f), 0.4f) + fadeOut(spring(1f, 1800f))) {
                    // A finger gets more room than the circle.
                    Box(Modifier.size(42.dp).tap(CircleShape, onTap = { send() }).semantics { contentDescription = words[if (writing.editing != null) R.string.save else R.string.send] }, Alignment.Center) {
                        Box(Modifier.size(32.dp).background(colors.accent, CircleShape), Alignment.Center) { Icon(if (writing.editing != null) Icons.Check else Icons.Send, null, size = 19.dp, color = Color.White) }
                    }
                }
            }
        }
    }
}

/** The message that is answered or edited, above the text. */
@Composable
private fun About(message: Message, edited: Boolean, words: Words, onClose: () -> Unit) {
    val colors = Inline.colors
    Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp, top = 8.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Box(Modifier.width(3.dp).height(34.dp).background(colors.accent, CircleShape))
        Column(Modifier.weight(1f)) {
            Text(words[if (edited) R.string.edit_message else R.string.reply], style = Type.small.copy(fontWeight = FontWeight.Medium), color = colors.accent, lines = 1)
            Text(remember(message) { words.preview(message) }, style = Type.small, color = colors.quiet, lines = 1)
        }
        Box(Modifier.defaultMinSize(40.dp, 40.dp).tap(CircleShape, onTap = onClose).semantics { contentDescription = words[R.string.cancel] }, Alignment.Center) { Icon(Icons.Close, null, size = 17.dp, color = colors.quiet) }
    }
}
