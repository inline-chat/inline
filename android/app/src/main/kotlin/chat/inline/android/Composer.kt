package chat.inline.android

import android.os.SystemClock
import android.view.KeyEvent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.VisibilityThreshold
import androidx.compose.animation.core.spring
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.isAltPressed
import androidx.compose.ui.input.key.isShiftPressed
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.toSize
import chat.inline.core.Parcel
import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.User
import chat.inline.timeline.Sent
import chat.inline.ui.Choice
import chat.inline.ui.FaceRow
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Menu
import chat.inline.ui.Shapes
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.Type
import chat.inline.ui.floating
import chat.inline.ui.tap
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** What is being written in a chat: a new message, an answer to one, or another text for one that is there. */
@Stable class Writing(text: String, names: List<Named> = emptyList()) {
    var value by mutableStateOf(TextFieldValue(text, TextRange(text.length))); private set
    val text get() = value.text
    /** Someone wrote here since the chat was opened. */
    var touched = false; private set
    var answering by mutableStateOf<Message?>(null); private set
    var editing by mutableStateOf<Message?>(null); private set
    /** What goes with it. */
    val picked = mutableStateListOf<Picked>()
    /** What was picked the last time is there again. Before that, nobody writes down that there is nothing. */
    internal var whole by mutableStateOf(false)
    /** A voice message that was recorded and isn't sent. It stands in the place of the field. */
    var spoken by mutableStateOf<Spoken?>(null)
    /** Messages of another chat that go after it. */
    var forward by mutableStateOf<Forward?>(null); private set
    /** What was begun before the edit. */
    private var aside = ""; private var asideNamed = emptyList<Named>()
    /** Goes up when the keyboard is wanted. */
    var wanted by mutableIntStateOf(0); private set
    private var had = 0
    /** Once for each time. */
    internal fun wants(): Boolean { val new = wanted > had; had = wanted; return new }

    // Where it is, for the message that flies out of it. In pixels of the window.
    var field: Rect? = null; var room = Rect.Zero
    /** It was sent as [sent], and is still in the field. When the phone is turned just then, it doesn't come back. */
    private var going: Any? = null; private var sent = ""

    /** People who are mentioned by their name, since they have no username that would say it. Whoever changes the name in the text takes the mention away. */
    var named by mutableStateOf(names); private set

    fun write(new: TextFieldValue) { if (new.text != value.text) { touched = true; if (named.isNotEmpty()) named = moved(named, value.text, new.text) }; value = new }
    private fun put(text: String) { named = emptyList(); value = TextFieldValue(text, TextRange(text.length)) }
    fun reply(to: Message) { if (editing != null) stop(); forward = null; answering = to; wanted++ }
    /** Answers a part of what someone wrote. It stands above what is written so far. */
    fun quote(to: Message, part: String) { reply(to); val head = part.trim().lines().joinToString("\n") { "> $it" } + "\n\n"; val all = head + text; named = named.map { it.copy(from = it.from + head.length) }; value = TextFieldValue(all, TextRange(all.length)); touched = true }
    fun forward(what: Forward) { if (editing != null) stop(); answering = null; forward = what }
    /** Puts something where the person is writing. */
    fun add(more: String) {
        if (editing != null) stop()
        val before = value.text.take(value.selection.min); val new = before + (if (before.isNotEmpty() && !before.last().isWhitespace()) " " else "") + more; write(TextFieldValue(new + value.text.drop(value.selection.max), TextRange(new.length))); wanted++
    }
    /** What is written after the @ that the person is at. Null: they aren't mentioning anyone. */
    val mentioning: String? get() = if (editing == null && value.selection.collapsed) MENTION.find(value.text.take(value.selection.end))?.groupValues?.get(1) else null
    /** By the username, which says it by itself, or else by the name. */
    fun mention(person: User) {
        val end = value.selection.end; val start = value.text.lastIndexOf('@', end - 1); if (start < 0) return; val name = "@" + (person.username?.ifBlank { null } ?: person.fullName()); val new = value.text.take(start) + "$name "
        write(TextFieldValue(new + value.text.drop(end).trimStart(' '), TextRange(new.length))); if (person.username.isNullOrBlank()) named = named + Named(start, name.length, person.id)
    }
    /** The beginning of a command to a bot, which is all that is written so far. Null: it is something else. */
    val commanding: String? get() = if (editing == null && value.selection.collapsed && value.text.startsWith('/') && value.text.drop(value.selection.end).isBlank()) COMMAND.matchEntire(value.text.take(value.selection.end))?.groupValues?.get(1) else null
    /** One that takes no more words is sent at once. */
    fun command(command: Command) { write(TextFieldValue(command.text + " ", TextRange(command.text.length + 1))); if (command.hint == null) due++ else wanted++ }
    /** Goes up when what is written is to be sent, without anyone having tapped on the button. */
    var due by mutableIntStateOf(0); private set
    private var paid = 0
    /** Once for each time. */
    internal fun owes(): Boolean { val new = due > paid; paid = due; return new }
    fun edit(message: Message) { if (editing == null) { aside = left(); asideNamed = if (going == null) named else emptyList() }; answering = null; forward = null; editing = message; put(Source.of(message)); wanted++ }
    /** An edit that came to nothing: its words come back, unless something else is being written by now. */
    fun again(message: Message, text: String) { if (editing != null || answering != null || this.text.isNotBlank()) return; val was = wanted; edit(message); put(text); wanted = was; returned = true }
    /** Nobody has seen it yet: whoever comes to the chat now finds it. */
    private var returned = false
    /** Without the answer, the edit or the forwarded messages. */
    fun stop() { answering = null; forward = null; returned = false; if (editing != null) { editing = null; put(aside); named = asideNamed; aside = ""; asideNamed = emptyList() } }

    private fun left() = if (going != null) text.removePrefix(sent) else text
    /** What to keep for the next time. */
    fun draft() = if (editing != null) aside else left()
    /** Who is mentioned by name in that. */
    fun names(): List<Named> = if (editing != null) asideNamed else if (going == null) named else emptyList()
    /** There is something here that someone would miss. */
    val begun get() = draft().isNotBlank() || picked.isNotEmpty() || forward != null || spoken != null
    /** Someone comes to the chat anew. What they were changing in it the last time is as it was. */
    internal fun anew() { if (returned) returned = false else if (editing != null) stop(); touched = false }

    /** Starts to send. The words stay in the field until the list takes them from there. Null: there is nothing to send, or it is on its way. */
    internal fun go(): (() -> Unit)? {
        if (!ready || going != null) return null
        val now = Any(); going = now; sent = text; val with = picked.toList(); val to = answering; val on = forward
        // Of this one only: the next can be on its way when this runs for the second time.
        return { if (going === now) { val rest = left(); val names = named.map { it.copy(from = it.from - (text.length - rest.length)) }.filter { it.from >= 0 }; put(rest); named = names; picked.removeAll(with); going = null; if (answering === to) answering = null; if (forward === on) forward = null } }.also { taken = it }
    }
    internal fun stay() { going = null }
    /** There is something to send, and all of it is there. */
    val ready get() = (text.isNotBlank() || picked.isNotEmpty() || forward != null) && picked.none { it.parcel == null }
    private var taken: () -> Unit = {}
    /** The list shows it now. */
    fun take(): Sent? { val words = sent.isNotBlank(); taken(); return field?.takeIf { words }?.let { Sent(it, room) } }

    /** With the message that is answered or edited, for when the phone is turned or the person comes back to the chat. */
    private fun all(): List<Any> {
        // The field shows only its beginning.
        val answered = answering?.takeIf { going == null }?.let { it.copy(message = it.message?.take(200), entities = null, block_content = null) }; val about = editing ?: answered
        val names = names().flatMap { listOf(it.from.toLong(), it.length.toLong(), it.person) }.toLongArray()
        return listOf(draft(), names) + if (about == null) emptyList() else listOf(about.encode(), editing != null, text)
    }

    companion object {
        private val COMMAND = Regex("/([\\p{L}\\p{N}_-]{0,40})")
        /** Where they are after a change. What is before it stays, what is after it moves, and what it goes into is gone. */
        internal fun moved(all: List<Named>, old: String, new: String): List<Named> {
            val head = old.commonPrefixWith(new).length; val tail = minOf(old.commonSuffixWith(new).length, minOf(old.length, new.length) - head); val end = old.length - tail; val by = new.length - old.length
            return all.mapNotNull { if (it.from + it.length <= head) it else if (it.from >= end) it.copy(from = it.from + by) else null }
        }
        private val MENTION = Regex("(?:^|\\s)@([\\p{L}\\p{M}\\p{N}_.'’-]{0,40})$")
        /** [kept]: the one that is still here. */
        internal fun saver(kept: () -> Writing?) = listSaver<Writing, Any>({ it.all() }) { all ->
            kept() ?: Writing(all[0] as String).apply {
                named = (all[1] as LongArray).toList().chunked(3) { (from, length, person) -> Named(from.toInt(), length.toInt(), person) }
                val about = all.getOrNull(2)?.let { Message.ADAPTER.decode(it as ByteArray) } ?: return@apply
                if (all[3] as Boolean) { edit(about); put(all[4] as String) } else reply(about)
                // The keyboard comes only when it is asked for.
                had = wanted
            }
        }
    }
}

/** Someone who is mentioned by name: where that stands in the text, and who it is. */
data class Named(val from: Int, val length: Int, val person: Long)

/** It outlives the page, with the photos in it. Only when Android ended the app in between is it made of what was saved, or of the draft. */
@Composable
internal fun rememberWriting(chat: Long, inline: Core.State.SignedIn): Writing {
    val all = inline.writing
    val writing = rememberSaveable(chat, saver = Writing.saver { all[chat] }) { all[chat]?.apply { anew() } ?: Writing(inline.drafts.all.value[chat] ?: "", inline.drafts.names(chat)) }.also { all[chat] = it }
    // What lies on the disk comes a moment later, and only once.
    LaunchedEffect(writing) {
        if (writing.whole) return@LaunchedEffect
        val (voice, files) = withContext(Dispatchers.IO) { inline.drafts.voice(chat, inline.core.recorder.folder) to inline.drafts.files(chat, inline.core.attach) }
        if (!writing.whole) { writing.whole = true; if (writing.spoken == null) writing.spoken = voice; writing.picked.addAll(0, files) }
    }
    return writing
}

/** Milliseconds between two taps that are one double tap. */
private const val TWICE = 500L

/** What was written, with everything that goes with it. */
class Outgoing(val text: String, val reply: Long? = null, val edited: Message? = null, val parcels: List<Parcel> = emptyList(), val forward: Forward? = null, val mentions: MessageEntities? = null, /** Nobody's phone makes a sound for it. */ val silent: Boolean = false)

/** What an agent in the chat is doing, and how to end that. */
class Stopping(val soon: Boolean, val stop: () -> Unit)

@Composable
internal fun Composer(writing: Writing, modifier: Modifier, /** The keyboard comes by itself. */ focus: Boolean, stopping: Stopping?, speech: Speech, attach: () -> List<Choice>, /** Outlives the page: what is sent goes out also when it is left at once. */ scope: CoroutineScope, send: suspend (Outgoing) -> Unit) {
    val words = LocalWords.current; val colors = Inline.colors; val focuser = remember { FocusRequester() }; val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(writing.wanted, focus) { if (writing.wants() || focus) { focuser.requestFocus(); keyboard?.show() } }
    // When an edit was saved: the button is the one that sends again at once, and a second tap on it wasn't meant for that.
    val saved = remember { longArrayOf(0) }
    fun send(silent: Boolean = false) {
        if (SystemClock.uptimeMillis() - saved[0] < TWICE) return
        val text = writing.text.trim(); val edited = writing.editing; val before = writing.text.length - writing.text.trimStart().length
        if (edited != null) { if (text.isEmpty()) return; saved[0] = SystemClock.uptimeMillis(); writing.stop(); if (text != Source.of(edited).trim()) scope.launch(start = CoroutineStart.UNDISPATCHED) { send(Outgoing(text, edited = edited)) }; return }
        // What was picked the last time isn't there yet, and would stay behind.
        if (!writing.whole) return
        val all = Outgoing(text, writing.answering?.id, parcels = writing.picked.mapNotNull { it.parcel }, forward = writing.forward, silent = silent,
            mentions = writing.named.map { MessageEntity(type = MessageEntity.Type.TYPE_MENTION, offset = (it.from - before).toLong(), length = it.length.toLong(), mention = MessageEntity.MessageEntityMention(it.person)) }.ifEmpty { null }?.let(::MessageEntities)); val clear = writing.go() ?: return
        // Without a list that takes them, the words go when they are in the database. If the phone is full, they just stay.
        // Undispatched: it is on its way there before this screen can go away.
        scope.launch(start = CoroutineStart.UNDISPATCHED) { try { send(all); delay(100); clear() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { writing.stay() } }
    }
    LaunchedEffect(writing.due, writing.whole) { if (writing.whole && writing.owes()) send() }
    // On a full phone it stays here, to be sent once more.
    fun speak(one: Spoken, silent: Boolean) { val to = writing.answering; val on = writing.forward; scope.launch(start = CoroutineStart.UNDISPATCHED) { try { send(Outgoing("", to?.id, parcels = listOf(one.parcel()), forward = on, silent = silent)); speech.keep(null); if (writing.answering === to && writing.forward === on && writing.editing == null) writing.stop() } catch (cancelled: CancellationException) { throw cancelled } catch (_: Exception) { writing.spoken = one; speech.keep(one) } } }
    val talking = rememberTalking(writing, speech, scope, ::speak); val live = talking.live; val spoken = writing.spoken?.takeIf { writing.editing == null && live == null }
    Row(modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp)) {
        Column(Modifier.weight(1f).floating(Shapes.field).onGloballyPositioned { writing.field = it.boundsInWindow() }) {
            val about: Any? = writing.editing ?: writing.answering ?: writing.forward; var last by remember { mutableStateOf(about) }; if (about != null) last = about
            AnimatedVisibility(about != null, enter = expandVertically(spring(1f, 700f, IntSize.VisibilityThreshold)) + fadeIn(), exit = shrinkVertically(spring(1f, 900f, IntSize.VisibilityThreshold)) + fadeOut()) { last?.let { About(it, writing.editing != null, words, writing::stop) } }
            if (writing.picked.isNotEmpty()) Tray(writing, words)
            Row(verticalAlignment = Alignment.Bottom) {
                if (live != null) SpeakingBar(live, talking, words) else if (spoken != null) SpokenBar(spoken, talking, speech.sound, words) else {
                if (writing.editing == null) {
                    var open by remember { mutableStateOf(false) }; val offered = remember(open, attach) { attach() }
                    Box { Box(Modifier.size(42.dp).tap(CircleShape) { open = true }.semantics { contentDescription = words[R.string.attach] }, Alignment.Center) { Icon(Icons.Plus, null, size = 22.dp, color = colors.quiet) }; Menu(open, { open = false }, offered) }
                }
                // Held sideways, a phone has little room above the keyboard.
                val most = with(LocalDensity.current) { (LocalWindowInfo.current.containerSize.height * 0.3f).toDp() }.coerceAtLeast(70.dp)
                Box(Modifier.weight(1f).heightIn(max = most).padding(start = if (writing.editing == null) 0.dp else 16.dp, end = 4.dp, top = 10.dp, bottom = 11.dp), Alignment.CenterStart) {
                    if (writing.text.isEmpty()) Text(words[R.string.message], color = colors.quiet.copy(alpha = 0.45f), lines = 1)
                    val names = writing.named; val look = remember(names, colors.accent) { if (names.isEmpty()) VisualTransformation.None else VisualTransformation { all -> TransformedText(AnnotatedString(all.text, names.filter { it.from + it.length <= all.text.length }.map { AnnotatedString.Range(SpanStyle(colors.accent), it.from, it.from + it.length) }), OffsetMapping.Identity) } }
                    BasicTextField(
                        writing.value, writing::write, Modifier.fillMaxWidth().focusRequester(focuser).onPreviewKeyEvent { key ->
                            // On a real keyboard, Return sends and Shift with it makes a new line. The one on the screen has a button for it.
                            val real = key.nativeKeyEvent.device?.isVirtual == false && key.nativeKeyEvent.flags and KeyEvent.FLAG_SOFT_KEYBOARD == 0; val sends = real && (key.key == Key.Enter || key.key == Key.NumPadEnter) && !key.isShiftPressed && !key.isAltPressed
                            if (sends && key.type == KeyEventType.KeyDown && key.nativeKeyEvent.repeatCount == 0) send(); sends
                        }.onGloballyPositioned { writing.room = Rect(it.positionInWindow(), it.size.toSize()) }.semantics { contentDescription = words[R.string.message] },
                        textStyle = Type.body.copy(color = colors.text), visualTransformation = look, cursorBrush = SolidColor(colors.accent), keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    )
                }
                AnimatedVisibility(stopping != null && writing.editing == null, enter = scaleIn(spring(0.75f, 900f), 0.4f) + fadeIn(spring(1f, 1400f)), exit = scaleOut(spring(1f, 1800f), 0.4f) + fadeOut(spring(1f, 1800f))) {
                    val soon = stopping?.soon != false
                    Box(Modifier.size(42.dp).tap(CircleShape, enabled = !soon) { stopping?.stop?.invoke() }.semantics { contentDescription = words[if (soon) R.string.stopping else R.string.stop] }, Alignment.Center) {
                        Box(Modifier.size(32.dp).background(colors.fill, CircleShape), Alignment.Center) { if (soon) Spinner(size = 16.dp, color = colors.quiet) else Icon(Icons.Stop, null, size = 19.dp) }
                    }
                }
                }
                val much = writing.text.isNotBlank() || writing.picked.isNotEmpty() || writing.forward != null || live?.free == true || spoken != null; val ready = writing.ready && (writing.whole || writing.editing != null) || live != null || spoken != null
                fun go(silent: Boolean = false) { if (live != null) talking.finish(silent) else if (spoken != null) talking.sendKept(silent) else send(silent) }
                if (talking.held || !much && writing.editing == null) Mic(talking, speech, scope, words)
                AnimatedVisibility(much, enter = scaleIn(spring(0.75f, 900f), 0.4f) + fadeIn(spring(1f, 1400f)), exit = scaleOut(spring(1f, 1800f), 0.4f) + fadeOut(spring(1f, 1800f))) {
                    // A finger gets more room than the circle.
                    var how by remember { mutableStateOf(false) }; Menu(how, { how = false }, listOf(Choice(words[R.string.send_silently], Icons.Mute) { go(silent = true) }))
                    Box(Modifier.size(42.dp).tap(CircleShape, enabled = ready, /* The server has no way to forward something without a sound. */ onLong = if (writing.editing == null && writing.forward == null) { { how = true } } else null, onLongLabel = words[R.string.send_silently], onTap = { go() }).semantics { contentDescription = words[if (writing.editing != null) R.string.save else R.string.send] }, Alignment.Center) {
                        Box(Modifier.size(32.dp).background(if (ready) colors.accent else colors.accent.copy(alpha = 0.4f), CircleShape), Alignment.Center) { Icon(if (writing.editing != null) Icons.Check else Icons.Send, null, size = 19.dp, color = Color.White) }
                    }
                }
            }
        }
    }
}

/** What goes with the message, above the text. A tap on the cross leaves one out. */
@Composable
private fun Tray(writing: Writing, words: Words) {
    val colors = Inline.colors
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(start = 10.dp, end = 10.dp, top = 10.dp), Arrangement.spacedBy(8.dp)) {
        for (one in writing.picked) key(one.id) {
            val picture = one.preview
            Box(Modifier.height(72.dp).then(if (picture != null || one.parcel == null && one.name.isEmpty()) Modifier.width(72.dp) else Modifier.widthIn(max = 220.dp)).clip(RoundedCornerShape(12.dp)).background(colors.fill)) {
                if (picture != null) {
                    Image(remember(picture) { picture.asImageBitmap() }, one.name, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
                    if (one.video) Text(one.under, Modifier.align(Alignment.BottomStart).padding(5.dp).background(Color.Black.copy(alpha = 0.5f), CircleShape).padding(horizontal = 6.dp, vertical = 1.dp), Type.tiny, Color.White, 1)
                } else if (one.name.isNotEmpty()) Row(Modifier.fillMaxHeight().padding(start = 12.dp, end = 36.dp), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
                    Icon(Icons.File, null, color = colors.quiet); Column { Text(one.name, style = Type.small, lines = 1); if (one.under.isNotEmpty()) Text(one.under, style = Type.tiny, color = colors.quiet, lines = 1) }
                }
                val part = one.part; if (one.parcel == null && part != null) Text("${(part * 100).toInt()} %", Modifier.align(Alignment.Center).background(Color.Black.copy(alpha = 0.55f), CircleShape).padding(horizontal = 7.dp, vertical = 2.dp), Type.tiny, Color.White, 1)
                else if (one.parcel == null) Spinner(Modifier.align(if (picture == null && one.name.isNotEmpty()) Alignment.BottomEnd else Alignment.Center).padding(8.dp), 18.dp, if (picture != null) Color.White else colors.quiet)
                // A finger gets more room than the circle.
                Box(Modifier.align(Alignment.TopEnd).size(34.dp).tap(CircleShape) { one.work?.cancel(); one.parcel?.let { it.file.delete(); it.first?.delete() }; writing.picked.remove(one) }.semantics { contentDescription = "${words[R.string.remove]}: ${one.name}" }, Alignment.Center) { Box(Modifier.size(20.dp).background(Color.Black.copy(alpha = 0.55f), CircleShape), Alignment.Center) { Icon(Icons.Close, null, size = 12.dp, color = Color.White) } }
            }
        }
    }
}

/** Someone who can be mentioned. [inside]: in the thread already. */
class Mentioned(val person: User, val inside: Boolean)

/** People whose name begins with what is written after an @, above the field. */
@Composable
internal fun Mentions(all: List<Mentioned>, words: Words, modifier: Modifier, onPick: (Mentioned) -> Unit) {
    if (all.isEmpty()) return
    Column(modifier.fillMaxWidth().padding(horizontal = 12.dp).floating(Shapes.menu).clip(Shapes.menu).heightIn(max = 232.dp).verticalScroll(rememberScrollState()).padding(vertical = 6.dp)) {
        for (one in all) FaceRow(one.person.face(), words.name(one.person), under = listOfNotNull(one.person.username?.ifBlank { null }?.let { "@$it" }, if (one.inside) null else words[R.string.adds_to_thread]).joinToString(" · ").ifEmpty { null }, size = 32.dp, onTap = { onPick(one) }) { if (!one.inside) Icon(Icons.Plus, null, size = 19.dp, color = Inline.colors.quiet) }
    }
}

/** Something that a bot in the chat can be told to do. [text] is what is written for that. */
class Command(val text: String, /** What else it wants to know. Null: nothing. */ val hint: String?, val under: String)

/** The commands that begin with what is written after a /, above the field. */
@Composable
internal fun Commands(all: List<Command>, modifier: Modifier, onPick: (Command) -> Unit) {
    if (all.isEmpty()) return
    val quiet = Inline.colors.quiet
    Column(modifier.fillMaxWidth().padding(horizontal = 12.dp).floating(Shapes.menu).clip(Shapes.menu).heightIn(max = 232.dp).verticalScroll(rememberScrollState()).padding(vertical = 6.dp)) {
        for (one in all) Column(Modifier.fillMaxWidth().tap { onPick(one) }.defaultMinSize(minHeight = 48.dp).padding(horizontal = 16.dp, vertical = 7.dp), Arrangement.Center) {
            Text(remember(one, quiet) { buildAnnotatedString { append(one.text); one.hint?.let { withStyle(SpanStyle(quiet, fontWeight = FontWeight.Normal)) { append("  $it") } } } }, style = Type.name, lines = 1); if (one.under.isNotEmpty()) Text(one.under, style = Type.small, color = quiet, lines = 1)
        }
    }
}

/** The message that is answered or edited, or those that are forwarded, above the text. */
@Composable
private fun About(message: Any, edited: Boolean, words: Words, onClose: () -> Unit) {
    val colors = Inline.colors
    Row(Modifier.fillMaxWidth().padding(start = 14.dp, end = 4.dp, top = 8.dp), Arrangement.spacedBy(10.dp), Alignment.CenterVertically) {
        Box(Modifier.width(3.dp).height(34.dp).background(colors.accent, CircleShape))
        Column(Modifier.weight(1f)) {
            Text(if (message is Forward) words.count(R.plurals.forward_messages, message.ids.size) else words[if (edited) R.string.edit_message else R.string.reply], style = Type.small.copy(fontWeight = FontWeight.Medium), color = colors.accent, lines = 1)
            Text(remember(message) { if (message is Forward) message.say else words.preview(message as Message) }, style = Type.small, color = colors.quiet, lines = 1)
        }
        Box(Modifier.defaultMinSize(40.dp, 40.dp).tap(CircleShape, onTap = onClose).semantics { contentDescription = words[R.string.cancel] }, Alignment.Center) { Icon(Icons.Close, null, size = 17.dp, color = colors.quiet) }
    }
}
