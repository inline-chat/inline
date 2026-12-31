package chat.inline.core

import chat.inline.protocol.Document
import chat.inline.protocol.Message
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.Photo
import chat.inline.protocol.UploadComplete
import java.io.File
import java.io.IOException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/**
 * A file to send. [file] is ours from then on. [media] says what it is, and is what the chat shows until the message is
 * back from the server. A video or a document can have a [first] picture beside it.
 */
class Parcel(val file: File, val media: MessageMedia, val first: File? = null)

/** The server has a file of ours, and calls it something else than we did until now. */
class Arrived(val file: File, val first: File?, val media: MessageMedia, val here: UploadComplete)

/**
 * The files of messages on their way, in a folder of the app's own, so that they are still there after the app was closed
 * and whatever they were made from is gone. Each is called by the number of its message.
 */
class Outbox(
    private val folder: File,
    internal val disk: CoroutineDispatcher = Dispatchers.IO,
    /** Where a file came from, and the address that it has in the message from now on. */
    private val moved: (File, String) -> Unit = { _, _ -> },
    /** A message went on to another chat. The server has its photo once more, under another name. */
    internal val copied: suspend (from: Message, to: Message) -> Unit = { _, _ -> },
    /** Before the chat shows the server's own, so that nobody loads what was here all the time. */
    internal val arrived: suspend (Arrived) -> Unit = {},
) {
    private val turn = Mutex()

    /** The file that an address in a message names, if it is one of these. */
    fun file(address: String): File? = address.takeIf { it.startsWith(OWN) }?.let { File(folder, it.removePrefix(OWN)) }

    internal fun file(number: Long) = File(folder, "$number")
    internal fun first(number: Long) = File(folder, "$number-first").takeIf { it.exists() }

    /** Moves them in, and [then] writes down what they belong to. Without that they would be cleared away. If it comes to nothing, such as on a full phone, they are back where they were, and it can be tried again. */
    internal suspend fun <T> take(parcels: List<Pair<Long, Parcel>>, then: suspend (List<MessageMedia>) -> T): T = turn.withLock {
        val done = ArrayList<Pair<File, File>>()
        try {
            withContext(disk) {
                if (!folder.isDirectory && !folder.mkdirs()) throw IOException("no folder")
                fun move(from: File, to: File) { from.into(to); done += from to to; moved(from, OWN + to.name) }
                for ((number, parcel) in parcels) { move(parcel.file, file(number)); parcel.first?.let { move(it, File(folder, "$number-first")) } }
            }
            then(parcels.map { (number, parcel) -> parcel.media.at("$OWN$number", if (parcel.first != null) "$OWN$number-first" else null) })
        } catch (trouble: Throwable) {
            withContext(NonCancellable + disk) { for ((from, to) in done) try { to.into(from) } catch (_: IOException) {} }
            throw trouble
        }
    }

    private fun File.into(there: File) { if (!renameTo(there)) { copyTo(there, overwrite = true); delete() } }

    /** Everything goes that belongs to none of the messages that are still on their way. */
    internal suspend fun tidy(there: suspend () -> Set<Long>) = turn.withLock {
        val names = withContext(disk) { folder.list() }.orEmpty(); if (names.isEmpty()) return@withLock
        val kept = there(); withContext(disk) { for (name in names) if (name.substringBefore('-').toLongOrNull() !in kept) File(folder, name).delete() }
    }

    private companion object { const val OWN = "own:" }
}

private fun MessageMedia.at(file: String, first: String?): MessageMedia {
    fun Photo.at(name: String) = copy(sizes = sizes.map { it.copy(cdn_url = name, file_unique_id = name) })
    return MessageMedia(
        photo = photo?.let { it.copy(photo = it.photo?.at(file)) },
        video = video?.let { it.copy(video = it.video?.let { v -> v.copy(cdn_url = file, file_unique_id = file, photo = first?.let { name -> v.photo?.at(name) }) }) },
        document = document?.let { it.copy(document = it.document?.let { d: Document -> d.copy(cdn_url = file, file_unique_id = file, photo = first?.let { name -> d.photo?.at(name) }) }) },
        voice = voice?.let { it.copy(voice = it.voice?.copy(cdn_url = file, file_unique_id = file)) },
    )
}
