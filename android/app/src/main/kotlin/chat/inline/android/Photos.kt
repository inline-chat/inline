package chat.inline.android

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.util.Base64
import android.util.LruCache
import chat.inline.core.Account
import chat.inline.protocol.Block
import chat.inline.protocol.Message
import chat.inline.protocol.Photo
import chat.inline.protocol.PhotoSize
import chat.inline.protocol.UserProfilePhoto
import chat.inline.ui.Pictures
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okio.ByteString

/** What a photo belongs to, so that its address can be asked for again: those of the server are good for a week. */
sealed interface Whose { data class Message(val chat: Long, val id: Long) : Whose; data class Person(val id: Long) : Whose }
/** A photo that knows whose it is. */
data class Owned(val photo: Any, val whose: Whose)

/** Gets photos from the server and keeps them: small ones in memory, and the files in the cache, which Android clears when the phone is full. */
class Photos(folder: () -> File, private val http: () -> OkHttpClient, private val work: CoroutineScope) : Pictures {
    /** A file on the server, or one of ours that is on its way there. [least]: how many pixels its shorter side has, if that is known. [larger]: the same photo with more pixels. */
    private class Source(val key: String, val url: String, val least: Int?, val whose: Whose?, val larger: List<String> = emptyList())
    /** The account that is open. It knows the files that are on their way, and can ask for new addresses. */
    @Volatile var account: Account? = null

    private val files by lazy { File(folder(), "photos") }
    private val memory = object : LruCache<String, Bitmap>((Runtime.getRuntime().maxMemory() / 6).toInt()) { override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount }
    private val dots = LruCache<ByteString, Bitmap>(300)
    private val going = HashMap<String, Deferred<Bitmap?>>()
    /** Goes up when an account leaves. What was still on its way for it isn't kept. */
    @Volatile private var round = 0
    /** A list that is flung asks for many at once. */
    private val doors = Semaphore(6); private val roads = Semaphore(6)

    init { work.launch(Dispatchers.IO) { tidy(first = true) } }

    override fun tiny(photo: Any): Bitmap? {
        val bytes = when (photo) { is Owned -> return tiny(photo.photo); is Photo -> { photo.sizes.firstOrNull()?.cdn_url?.let { small[it] }?.let { return it }; photo.sizes.firstNotNullOfOrNull { it.bytes?.takeIf { bytes -> bytes.size > 3 } } }; is UserProfilePhoto -> photo.stripped_thumb; else -> null } ?: return null
        return dots[bytes] ?: dots(bytes)?.also { dots.put(bytes, it) }
    }

    /** What is sent from here, as it was shown above the field: by its file first, and then by the address that it has while it is on its way. */
    private val small = LruCache<String, Bitmap>(24)
    fun small(file: File, picture: Bitmap) { small.put(file.path, picture) }
    fun moved(from: File, address: String) { small.remove(from.path)?.let { small.put(address, it) } }

    /** All of a photo's pixels, as far as it was read whole. The server can call it larger than it is. */
    private val whole = java.util.Collections.synchronizedSet(HashSet<String>())
    override fun here(photo: Any, pixels: Int): Bitmap? = source(photo, pixels)?.let { source -> memory[source.key]?.takeIf { it.enough(source, pixels) } }
    private fun Bitmap.enough(source: Source, pixels: Int) = min(width, height) * 1.25f >= min(pixels, source.least ?: Int.MAX_VALUE) || source.key in whole

    override val back = MutableStateFlow(0)
    override suspend fun get(photo: Any, pixels: Int, keep: Boolean): Bitmap? {
        val source = source(photo, pixels) ?: return null; memory[source.key]?.takeIf { it.enough(source, pixels) }?.let { return it }
        // In the app's own scope: someone else may wait for it when whoever asked first is gone.
        val now = round; val job = synchronized(going) { val name = "${source.key} $pixels $keep"; going.getOrPut(name) { work.async(Dispatchers.IO) { try { load(source, pixels, now, keep) } finally { synchronized(going) { going -= name } } } } }
        return job.await()
    }

    /** The smallest one with enough pixels, or else the largest. */
    private fun source(photo: Any, pixels: Int, whose: Whose? = null): Source? = when (photo) {
        is Owned -> source(photo.photo, pixels, photo.whose)
        is Photo -> photo.sizes.filter { it.cdn_url != null && it.w > 0 && it.h > 0 }.sortedBy { min(it.w, it.h) }.let { all -> val at = all.indexOfFirst { min(it.w, it.h) >= pixels }.let { if (it < 0) all.size - 1 else it }; all.getOrNull(at)?.let { Source(photo.key(it), it.cdn_url!!, min(it.w, it.h), whose, all.drop(at + 1).map { one -> photo.key(one) }) } }
        is UserProfilePhoto -> photo.cdn_url?.let { Source(photo.file_unique_id ?: "person-${photo.photo_id}", it, null, whose) }
        is SpacePhoto -> Source(photo.id, photo.url, null, null)
        else -> null
    }

    private fun Photo.key(size: PhotoSize) = size.file_unique_id ?: "$id-${size.type}"

    private suspend fun load(source: Source, pixels: Int, now: Int, keep: Boolean): Bitmap? = try {
        if (round != now) return null
        val file = file(source) ?: return null
        doors.withPermit {
            if (round != now) { if (file.parentFile == files) file.delete(); return null }
            var full = false
            val bitmap = try {
                ImageDecoder.decodeBitmap(ImageDecoder.createSource(file)) { decoder, info, _ ->
                    val sample = sample(info.size.width, info.size.height, pixels); full = sample == 1; decoder.setTargetSampleSize(sample)
                }
            } catch (broken: Exception) { if (file.parentFile == files) file.delete(); throw broken }
            if (!keep) return bitmap
            // Its key first: whoever finds the picture asks whether it is all of it.
            if (full) whole += source.key else whole -= source.key
            bitmap.also { memory.put(source.key, it); if (file.parentFile != files) sizes[file.name] = source.key to pixels }
        }
    } catch (stopped: CancellationException) { throw stopped } catch (_: Exception) { null } catch (_: OutOfMemoryError) { memory.evictAll(); null }

    /** One that is on its way to the server lies in a folder of its own. */
    private suspend fun file(source: Source): File? {
        account?.outbox?.file(source.url)?.let { return it }
        // One that was sent from here is there only as it was sent, and none of the smaller ones that the server makes of it.
        val file = (listOf(source.key) + source.larger).map(::place).find { it.exists() } ?: place(source.key)
        // Those that have to be got wait for each other, and never hold up one that is here.
        if (!file.exists()) { if (!roads.withPermit { file.exists() || Files.fetch(http(), source.url, { renew(source) }, LARGEST, file) }) return null; if (came.addAndGet(file.length()) > OFTEN) { came.set(0); tidy() } }
        file.setLastModified(System.currentTimeMillis()); return file
    }
    // Whoever sends a photo picks its name. This way it can't be one of another file.
    private fun place(key: String) = File(files, Files.digest(key))

    /** Asks the server for what the photo belongs to, and finds the same photo in it. */
    private suspend fun renew(source: Source): String? = try {
        val account = account
        when (val whose = source.whose) {
            is Whose.Message -> account?.renew(whose.chat, whose.id)?.photos()?.firstNotNullOfOrNull { photo -> photo.sizes.find { photo.key(it) == source.key }?.cdn_url }
            is Whose.Person -> account?.renew(whose.id)?.profile_photo?.takeIf { it.file_unique_id == source.key || "person-${it.photo_id}" == source.key }?.cdn_url
            null -> null
        }
    } catch (stopped: CancellationException) { throw stopped } catch (_: Exception) { null }

    /** One of ours that is on the server now. Its picture is here already, under the name it has there. */
    fun keep(photo: Photo, file: File) {
        val to = place(photo.key(photo.best() ?: return)); if (!to.exists()) Files.put(file, to)
        // What is on screen stays there under its new name, or it would be a few dots of color for a moment.
        sizes.remove(file.name)?.let { (before, pixels) -> val new = source(photo, pixels)?.key ?: return; if (before in whole) whole += new; memory[before]?.let { memory.put(new, it) } }
    }
    /** The server has a photo once more, under other names. What is here of it is here under those too. */
    fun copied(from: Photo, to: Photo) {
        for (size in to.sizes) {
            val before = from.sizes.find { it.type == size.type }?.let { from.key(it) } ?: continue; val new = to.key(size); if (new == before) continue
            place(before).takeIf { it.exists() }?.let { file -> place(new).let { if (!it.exists()) Files.put(file, it) } }
            if (before in whole) whole += new; memory[before]?.let { memory.put(new, it) }
        }
    }
    /** What was read of files that are on their way: under which name it is in memory, and for how many pixels. */
    private val sizes = ConcurrentHashMap<String, Pair<String, Int>>()

    /** The file of a photo as it is on the server, to save or share it. */
    suspend fun file(photo: Any): File? = withContext(Dispatchers.IO) { try { source(photo, Int.MAX_VALUE)?.let { file(it) }?.takeIf { it.isFile } } catch (stopped: CancellationException) { throw stopped } catch (_: Exception) { null } }

    /** The ones that weren't looked at for longest go first. */
    private fun tidy(first: Boolean = false) {
        // Half of one can be on its way right now, but not when the app has just begun.
        val old = if (first) Long.MAX_VALUE else System.currentTimeMillis() - 24 * 3_600_000; val (parts, all) = files.listFiles().orEmpty().partition { it.name.startsWith(".part") }
        parts.forEach { if (it.lastModified() < old) it.delete() }; var room = MOST; all.sortedByDescending { it.lastModified() }.forEach { room -= it.length(); if (room < 0) it.delete() }
    }
    /** How much came since that was done the last time. */
    private val came = AtomicLong()

    fun size() = files.whole()
    /** Of the account that is leaving, or since someone wants the room. */
    fun clear() { round++; sizes.clear(); small.evictAll(); memory.evictAll(); whole.clear(); dots.evictAll(); files.deleteRecursively() }

    companion object {
        private const val LARGEST = 40_000_000L; private const val MOST = 200_000_000L; private const val OFTEN = 20_000_000L
        /** What is drawn and kept in memory of one photo, at most: as much as a large phone has pixels, three times. */
        private const val PIXELS = 12_000_000L

        /** Reads a photo at its half, its quarter and so on: as small as [pixels] on its shorter side allows. One that is very long is read smaller. */
        fun sample(wide: Int, high: Int, pixels: Int): Int { var sample = max(1, Integer.highestOneBit(max(1, min(wide, high) / max(1, pixels)))); while (wide.toLong() / sample * (high.toLong() / sample) > PIXELS) sample *= 2; return sample }

        /** The server leaves out what all of them begin with. */
        fun dots(bytes: ByteString): Bitmap? = jpeg(bytes, Base64.decode(HEAD, Base64.DEFAULT))?.let { BitmapFactory.decodeByteArray(it, 0, it.size) }
        fun jpeg(bytes: ByteString, head: ByteArray): ByteArray? {
            if (bytes.size < 4 || bytes[0].toInt() != 1) return null
            val out = head + bytes.substring(3).toByteArray() + byteArrayOf(0xFF.toByte(), 0xD9.toByte())
            out[145] = 0; out[146] = bytes[1]; out[147] = 0; out[148] = bytes[2]
            return out
        }
        internal const val HEAD = "/9j/2wBDACgcHiMeGSgjISMtKygwPGRBPDc3PHtYXUlkkYCZlo+AjIqgtObDoKrarYqMyP/L2u71////m8H////6/+b9//j/2wBDASstLTw1PHZBQXb4pYyl+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj4+Pj/wAARCAAAAAADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9o="
    }
}

/** Every photo that comes with a message. */
internal fun Message.photos(): List<Photo> = listOfNotNull(media?.photo?.photo, media?.video?.video?.photo, media?.document?.document?.photo) + attachments?.attachments.orEmpty().flatMap { one -> one.url_preview?.let { listOfNotNull(it.photo, it.media?.photo, it.media?.video?.photo) }.orEmpty() } + block_content?.blocks.orEmpty().flatMap { it.photos() }
private fun Block.photos(): List<Photo> = listOfNotNull(image?.ready) + album?.images.orEmpty().mapNotNull { it.ready } + (quote?.children ?: disclosure?.children ?: callout?.children ?: plan_proposal?.children ?: approval?.children ?: list?.items?.flatMap { it.children }).orEmpty().flatMap { it.photos() }
