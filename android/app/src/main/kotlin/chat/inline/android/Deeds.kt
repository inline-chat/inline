package chat.inline.android

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.FileProvider
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.core.engine.ConnectionLost
import chat.inline.protocol.BlockForm
import chat.inline.protocol.Message
import chat.inline.protocol.MessageAction
import chat.inline.protocol.MessageActionAlert
import chat.inline.protocol.MessageFormSubmission
import chat.inline.protocol.MessageFwdHeader
import chat.inline.protocol.Peer
import chat.inline.protocol.Video
import chat.inline.timeline.Live
import chat.inline.timeline.Picture
import chat.inline.timeline.Playing
import chat.inline.timeline.Row
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Something in a message that is a file: a video, a voice message, or any other. [key] is the line of the message, and [id] the server's name for the file. */
internal class Thing(val key: Long, val message: Message, val id: String, val name: String, val url: String?, val mime: String, val kind: Kind) { enum class Kind { Video, Voice, Other } }

internal const val VOICE = "voice.m4a"
internal fun videoName(video: Video) = "video-${video.id}.mp4"
internal fun Message.thing(key: Long): Thing? {
    media?.video?.video?.let { return Thing(key, this, it.file_unique_id ?: "video-${it.id}", videoName(it), it.cdn_url, "video/mp4", Thing.Kind.Video) }
    media?.voice?.voice?.let { return Thing(key, this, it.file_unique_id ?: "voice-${it.id}", VOICE, it.cdn_url, it.mime_type, Thing.Kind.Voice) }
    media?.document?.document?.let { return Thing(key, this, it.file_unique_id ?: "document-${it.id}", it.file_name.ifBlank { "file" }, it.cdn_url, it.mime_type, Thing.Kind.Other) }
    return null
}

/** What bots were told in a chat, and what is being filled in for them. It is there as long as the app is: an answer can take long, and nobody has to wait for it in the chat. */
@Stable internal class Told {
    /** The buttons and forms whose answer isn't here yet, and what the message was like when they were pressed. */
    val pressed = MutableStateFlow(emptyMap<Pair<Long, String>, Message>())
    val filled = HashMap<Pair<Long, String>, Filling>()
    /** The forms that a bot has, and what they asked. It closes one that is answered. Until then nobody answers it a second time, unless the bot asks something else in it. */
    val done = mutableStateMapOf<Pair<Long, String>, Any>()
    var alert by mutableStateOf<MessageActionAlert?>(null)
}

/** What someone does with the messages of a chat besides reading them: files, voice messages, and the buttons of bots. It is there as long as the chat is on screen. */
@Stable internal class Deeds(private val core: Core, private val inline: Core.State.SignedIn, private val chat: Long, private val context: Context, private val scope: CoroutineScope, private val page: () -> Page?, private val write: (String) -> Unit, private val go: (Place) -> Unit) {
    private val account = inline.account; private val told = inline.told.getOrPut(chat) { Told() }; private val words get() = core.words.value
    /** What was opened or closed by hand in what agents write, by row. */
    val open = MutableStateFlow(emptyMap<Long, Map<Int, Boolean>>())
    fun pin(message: Long, on: Boolean) { inline.act { pinMessage(chat, message, on) } }
    fun fold(row: Row, id: Int, now: Boolean) = open.update { it + (row.key to (it[row.key].orEmpty() + (id to !now))) }

    // ---- files ----

    /** The voice message that was asked for last. One that comes later isn't played any more. */
    private var wanted: String? = null

    /** What goes on with the files and buttons of the messages. */
    fun live(pages: Flow<Page>): Flow<Live> {
        val here = combine(pages.map { it.things }.distinctUntilChanged { a, b -> a.size == b.size && a.indices.all { a[it].id == b[it].id && a[it].key == b[it].key } }, core.files.changed) { things, _ -> things to things.filter { here(it) != null }.mapTo(HashSet()) { it.key } }.flowOn(Dispatchers.IO)
        return combine(account.uploads, core.files.going, here, core.sound.now, waiting(pages)) { up, down, (things, here), sound, pressed ->
            val parts = HashMap<Long, Float>(); for (thing in things) (up[thing.key] ?: down[thing.id])?.let { parts[thing.key] = it }
            // Photos have nothing to be got here, but they can be on their way out.
            for ((key, part) in up) parts[key] = part
            Live(parts, here, sound?.let { now -> things.find { it.id == now.id }?.let { Playing(it.key, now.at, now.time, now.on) } }, pressed)
        }.distinctUntilChanged()
    }

    private fun own(thing: Thing): File? = thing.url?.let(account.outbox::file)
    fun here(thing: Thing): File? = own(thing)?.takeIf { it.isFile } ?: core.files.here(thing.id, thing.name)
    /** Gets it if it isn't here. Null when it can't be had now, or someone stopped it. */
    suspend fun file(thing: Thing): File? = withContext(Dispatchers.IO) { own(thing)?.takeIf { it.isFile } ?: core.files.get(Wanted(thing.id, thing.name, thing.url) { try { account.renew(thing.message.chat_id, thing.message.id)?.thing(thing.key)?.url } catch (stopped: CancellationException) { throw stopped } catch (_: Exception) { null } }) }

    fun thing(key: Long): Thing? = page()?.message(key)?.thing(key)

    /** A tap on a file. The first one gets it, one while it comes stops that, and the next one opens it. */
    fun touch(key: Long) {
        val thing = thing(key) ?: return
        if (thing.kind == Thing.Kind.Video) { view(Picture(thing.id, 16, 9, words[R.string.video], key = key, video = true)); return }
        if (thing.kind == Thing.Kind.Voice && core.sound.turn(thing.id)) { wanted = null; return }
        if (thing.id in core.files.going.value) { core.files.stop(thing.id); return }
        scope.launch {
            val before = withContext(Dispatchers.IO) { here(thing) }; if (thing.kind == Thing.Kind.Voice) wanted = thing.id
            val file = file(thing)
            if (file == null) { if (!stopped(thing)) core.notices.show(words[R.string.cant_get]); return@launch }
            if (thing.kind == Thing.Kind.Voice) { if (wanted == thing.id && !core.sound.play(thing.id, file)) core.notices.show(words[R.string.cant_open]) }
            else if (before != null) show(thing, file)
        }
    }
    /** Whoever stopped it knows that it isn't here. */
    private fun stopped(thing: Thing) = core.files.stopped(thing.id)
    fun seek(key: Long, to: Float) { thing(key)?.let { core.sound.seek(it.id, to) } }

    // ---- to other apps, and to the phone ----

    private fun shared(file: File): Uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    /** By the end of its name, which is what other apps go by. Whoever sent it says what it is, but that needn't be so. */
    private fun mime(file: File, said: String) = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase()) ?: said.ifBlank { null }?.takeIf { it.count { c -> c == '/' } == 1 } ?: "application/octet-stream"

    private suspend fun show(thing: Thing, file: File) {
        // What is still on its way lies where other apps can't be let in.
        if (own(thing) != null) return
        try { context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(shared(file), mime(file, thing.mime)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)) } catch (_: ActivityNotFoundException) { core.notices.show(words[R.string.no_app]) } catch (_: SecurityException) { core.notices.show(words[R.string.cant_open]) }
    }

    /** The file behind a photo, a video or anything else, under a name that says what it is. */
    private suspend fun ready(picture: Picture): Pair<File, String>? {
        if (picture.video) return thing(picture.key)?.let { thing -> file(thing)?.let { it to thing.mime } }
        val from = core.photos.file(picture.source) ?: return null
        return withContext(Dispatchers.IO) {
            val png = from.inputStream().use { it.read() } == 0x89; val folder = File(context.cacheDir, "shared").apply { mkdirs() }
            val to = File(folder, "Inline ${Files.digest(from.name).take(8)}.${if (png) "png" else "jpg"}"); from.copyTo(to, overwrite = true); to to if (png) "image/png" else "image/jpeg"
        }
    }

    fun save(picture: Picture) = doing { ready(picture)?.let { (file, mime) -> save(file, file.name, mime) } }
    fun save(thing: Thing) = doing { file(thing)?.let { save(it, thing.name, mime(it, thing.mime)) } }
    fun save(all: List<Picture>) = doing { var got = 0; for (one in all) ready(one)?.let { (file, mime) -> put(file, file.name, mime); got++ }; if (got == all.size) { core.notices.show(words[R.string.saved]); true } else null }
    fun share(picture: Picture) = doing { ready(picture)?.let { (file, mime) -> share(file, mime); true } }
    fun share(thing: Thing) = doing { file(thing)?.let { share(it, mime(it, thing.mime)); true } }

    /** [work] says whether it did it. Null: it couldn't get what it needs. */
    private fun doing(work: suspend () -> Boolean?) { scope.launch {
        val done = try { work() } catch (stopped: CancellationException) { throw stopped } catch (_: Exception) { false }
        if (done != true) core.notices.show(words[if (done == null) R.string.cant_get else R.string.refused])
    } }

    /** Photos and videos go to the gallery, and everything else to the downloads. Android wants no permission for that. */
    private suspend fun put(file: File, name: String, mime: String) {
        withContext(Dispatchers.IO) {
            val (all, folder) = when { mime.startsWith("image/") -> MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_PICTURES; mime.startsWith("video/") -> MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_MOVIES; else -> MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to Environment.DIRECTORY_DOWNLOADS }
            val to = context.contentResolver.insert(all, ContentValues().apply { put(MediaStore.MediaColumns.DISPLAY_NAME, Files.safe(name)); put(MediaStore.MediaColumns.MIME_TYPE, mime); put(MediaStore.MediaColumns.RELATIVE_PATH, "$folder/Inline"); put(MediaStore.MediaColumns.IS_PENDING, 1) }) ?: throw IOException()
            // Half a file is nothing that anyone wants to find.
            try { context.contentResolver.openOutputStream(to)!!.use { out -> file.inputStream().use { it.copyTo(out) } }; context.contentResolver.update(to, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null) } catch (trouble: Exception) { context.contentResolver.delete(to, null, null); throw trouble }
        }
    }
    private suspend fun save(file: File, name: String, mime: String): Boolean { put(file, name, mime); core.notices.show(words[R.string.saved]); return true }

    private fun share(file: File, mime: String) {
        val uri = shared(file); val send = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION); send.clipData = ClipData.newRawUri(null, uri)
        // Not to the app itself, which has forwarding for that.
        context.startActivity(Intent.createChooser(send, null).putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(ComponentName(context, MainActivity::class.java))))
    }

    // ---- photos and videos ----

    /** The one that is over the whole screen, and those before and after it. */
    var viewed by mutableStateOf<Pair<List<Picture>, Int>?>(null)
    fun view(picture: Picture) { val all = page()?.pictures.orEmpty(); val at = all.indexOfFirst { it == picture }; viewed = if (at < 0) listOf(picture) to 0 else all to at }

    // ---- the buttons of bots ----

    /** The ones that wait for an answer. When the message is another one since, it says by itself what came of it, often before the bot answers. Only a form still waits then, until the bot has it. */
    private fun waiting(pages: Flow<Page>): Flow<Set<Pair<Long, String>>> = combine(pages, told.pressed) { page, pressed -> pressed.filter { (name, then) -> waits(name, then, page) }.keys }.distinctUntilChanged()
    private fun waits(name: Pair<Long, String>, then: Message, page: Page?): Boolean { val now = page?.message(name.first); return now == null || now === then || name.second.startsWith(Rows.FORM) || now.message == then.message && now.actions == then.actions && now.block_content == then.block_content }
    private fun waits(name: Pair<Long, String>) = told.pressed.value[name]?.let { waits(name, it, page()) } == true
    /** Wants to be sure first. */
    var asking by mutableStateOf<Pair<Row, MessageAction>?>(null)
    var alert by told::alert

    fun press(row: Row, id: String) { if (id.startsWith(Rows.FORM)) { if (!waits(row.key to id)) filling = row to id.removePrefix(Rows.FORM); return }; val action = page()?.message(row)?.actions?.rows.orEmpty().firstNotNullOfOrNull { line -> line.actions.find { it.action_id == id } } ?: return; if (action.confirm != null) asking = row to action else press(row, action) }
    fun press(row: Row, action: MessageAction) {
        asking = null; val message = page()?.message(row) ?: return; val name = row.key to action.action_id
        action.copy_text?.let { copy(context, it.text); if (android.os.Build.VERSION.SDK_INT < 33) scope.launch { core.notices.show(words[R.string.copied]) }; return }
        action.open_url?.let { open(context, it.url); return }
        action.compose?.let { write(it.text); return }
        action.open_link?.let { link -> scope.launch { inline.soon { place(link.peer_id, link.message_id)?.let(go) } }; return }
        if (action.callback != null) ask(row, message, name, action.action_id, null)
    }

    /** The form that is being filled in: its row, and its name. */
    var filling by mutableStateOf<Pair<Row, String>?>(null)
    /** What was filled in stays when the sheet is closed. */
    fun filled(row: Row, form: String) = told.filled.getOrPut(row.key to form) { Filling() }
    /** The bot closed it, or took it away. */
    fun closed(row: Row, form: String) { filling = null; told.filled -= row.key to form; told.done -= row.key to form }
    /** The bot has it, and hasn't answered. */
    @Composable fun waits(row: Row, form: String): Boolean { val now by told.pressed.collectAsStateWithLifecycle(); return row.key to Rows.FORM + form in now }
    fun form(message: Message, id: String): BlockForm? = message.forms().find { it.form_id == id && !it.closed }
    fun answer(row: Row, message: Message, form: BlockForm, with: MessageFormSubmission) = ask(row, message, row.key to Rows.FORM + form.form_id, form.form_id, with) {
        val name = row.key to form.form_id; told.filled[name]?.sent(form); told.done[name] = form.asked(message.message.orEmpty()); told.pressed.update { it - (row.key to Rows.FORM + form.form_id) }
        if (filling?.let { it.first.key to it.second } == name) filling = null
    }
    fun answered(row: Row, message: Message, form: BlockForm): Boolean { val then = told.done[row.key to form.form_id] ?: return false; return then == form.asked(message.message.orEmpty()) }

    /** Tells the bot, and waits for what it says to that. */
    private fun ask(row: Row, message: Message, name: Pair<Long, String>, id: String, form: MessageFormSubmission?, taken: () -> Unit = {}) {
        if (waits(name)) return
        told.pressed.update { it + (name to message) }; val since = System.nanoTime()
        // Also when the chat is left meanwhile.
        inline.lasting.launch {
            try { account.press(chat, message.id, id, form, taken)?.let { core.tell(it, context, (System.nanoTime() - since) / 1_000_000_000) { alert = it } } }
            catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { core.notices.show(words[if (trouble is ConnectionLost) R.string.no_connection else R.string.action_failed]) }
            finally { told.pressed.update { if (it[name] === message) it - name else it } }
        }
    }
    private suspend fun place(peer: Peer?, message: Long?): Place? = (peer?.chat?.chat_id ?: peer?.user?.user_id?.let { account.direct(it) })?.let { Place.Chat(it, message) }

    /**
     * Where a message comes from that was forwarded. Of a chat of two only its people are known, seen from whoever forwarded it, and
     * the number of the message counts in their chat, which needn't be ours. So that leads to the chat with whoever wrote it.
     */
    fun original(message: Message) { scope.launch { inline.soon {
        val from = message.fwd_from ?: return@soon; val chat = from.from_peer_id?.chat?.chat_id; val me = self.first { it != null }!!.id
        val to = if (chat != null) Place.Chat(chat, from.from_message_id.takeIf { it != 0L }).takeIf { find(chat) } else Place.Chat(direct(listOfNotNull(from.from_id, from.from_peer_id?.user?.user_id, message.from_id).firstOrNull { it != 0L && it != me } ?: me))
        if (to != null) go(to) else scope.launch { core.notices.show(words[R.string.no_original]) }
    } } }

    // ---- where links lead ----

    /** Those in messages that this app made itself, and pages of Inline that are chats. False: it is for a browser. */
    fun follow(link: String): Boolean {
        fun to(text: String, then: suspend (Long) -> Place?) { val id = text.toLongOrNull() ?: return; scope.launch { inline.soon { then(id)?.let(go) } } }
        when {
            link.startsWith(PERSON) -> to(link.removePrefix(PERSON)) { Place.Chat(account.direct(it)) }
            link.startsWith(CHAT) -> to(link.removePrefix(CHAT)) { Place.Chat(it) }
            link.startsWith(THREAD) -> { val (space, title) = link.removePrefix(THREAD).split(':', limit = 2); inline.lists.shown.value.lines.find { it.title.equals(title, ignoreCase = true) && (space == "0" || it.space == null || "${it.space}" == space) }?.let { go(Place.Chat(it.id)) } ?: scope.launch { core.notices.show(words[R.string.thread_not_found]) } }
            link.startsWith(SAY) -> write(link.removePrefix(SAY))
            link.startsWith(COPY) -> { copy(context, link.removePrefix(COPY)); if (android.os.Build.VERSION.SDK_INT < 33) scope.launch { core.notices.show(words[R.string.copied]) } }
            else -> core.door.value = Door.of(link) ?: return false
        }
        return true
    }

    companion object {
        /** Of a chat, for others who are in it. */
        fun link(chat: Long) = "https://inline.chat/c/$chat"
    }
}
