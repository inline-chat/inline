package chat.inline.android

import android.content.Context
import android.graphics.Bitmap
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.CancellationSignal
import android.os.OperationCanceledException
import android.provider.OpenableColumns
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import chat.inline.core.Parcel
import chat.inline.protocol.Document
import chat.inline.protocol.MessageDocument
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.MessagePhoto
import chat.inline.protocol.MessageVideo
import chat.inline.protocol.Photo
import chat.inline.protocol.PhotoSize
import chat.inline.protocol.Video
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext

/** Something that goes with the message that is being written. It is made ready while the person writes. */
@Stable class Picked(val from: Uri, val how: How) {
    enum class How { /** A photo of the phone's own camera: people take many of them, and look at them on a phone. */ Camera, Look, /** As it is, also a photo. */ File }
    val id: String = UUID.randomUUID().toString()
    var name by mutableStateOf(""); var under by mutableStateOf(""); var preview by mutableStateOf<Bitmap?>(null); var video by mutableStateOf(false)
    /** Null while it is made ready. */
    var parcel by mutableStateOf<Parcel?>(null)
    /** How much of that is done, for a video. Null: nobody can say. */
    var part by mutableStateOf<Float?>(null)
    /** The original of a video that is being made smaller. It is kept until the small one is written down, and with it the work goes on after the app was ended. */
    internal var waiting by mutableStateOf<File?>(null)
    /** How often that was begun. */
    internal var tries = 1
    /** What makes it ready. It ends when someone leaves this out. */
    internal var work: Job? = null
}

/** Why something can't be sent. [say] is for the person. */
class NotSent(val say: Int) : IOException()

/**
 * Makes what someone picked ready to be sent. Everything is copied first, since the right to read it can end when the app
 * is left. Photos are drawn anew, which makes them smaller and leaves behind where and with what they were taken.
 */
class Attach(private val context: Context) {
    // Not with what Android clears when it wants room: a photo can wait here for days until its message is sent.
    private val folder = File(context.filesDir, "picked")
    /** Ten photos at once are more than a phone has room for. Two are read at a time, and copied is as many as there are. */
    private val doors = Semaphore(2)
    /** The phone has one or two of what makes videos small. */
    private val studio = Semaphore(1)
    private fun new(end: String = "") = File(folder.apply { mkdirs() }, UUID.randomUUID().toString() + end)
    /** Where the camera app puts its picture. */
    fun camera(): File = File(File(context.cacheDir, "camera").apply { mkdirs() }, "${UUID.randomUUID()}.jpg")

    /** The original of a video stays: whoever asked takes it away when the small one is written down. [begun]: from here on it can go on after the app was ended. */
    suspend fun prepare(one: Picked, words: Words, begun: () -> Unit = {}): Parcel = withContext(Dispatchers.IO) {
        // It was begun before the app was ended.
        val old = one.waiting
        // Another app picks the address. One of our own files isn't for anyone.
        if (old == null && (one.from.scheme != "content" || one.from.authority.orEmpty().startsWith(context.packageName) && one.how != Picked.How.Camera)) throw NotSent(R.string.cant_open)
        val type = if (old != null) VIDEO else context.contentResolver.getType(one.from).orEmpty().lowercase(); var name = one.name; var size = -1L
        if (old == null) try { context.contentResolver.query(one.from, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row -> if (row.moveToFirst()) { name = row.getString(0).orEmpty(); size = if (row.isNull(1)) -1 else row.getLong(1) } } } catch (stopped: CancellationException) { throw stopped } catch (_: Exception) {}
        name = Files.safe(name.ifBlank { words[R.string.file] }); if (size > MOST) throw NotSent(R.string.too_large)
        if (old == null) { one.name = name; one.under = if (size > 0) words.size(size) else "" }
        try {
            // The app that has it can take its time, and holds up nothing else with that.
            val file = old ?: copy(one.from); var used = false
            try {
                val ready = if (one.how == Picked.How.File) null else if (type.startsWith("image/") && type != "image/gif") doors.withPermit { photo(one, file) } else if (type == VIDEO) video(one, file, words, begun) else null
                (ready ?: document(file, name, type)).also { used = it.file == file || one.waiting == file }
            } finally { if (!used) file.delete() }
        } catch (trouble: NotSent) { throw trouble } catch (stopped: CancellationException) { throw stopped } catch (_: SecurityException) { throw NotSent(R.string.cant_open) } catch (_: IOException) { throw NotSent(R.string.cant_open) } catch (_: OutOfMemoryError) { throw NotSent(R.string.cant_open) } catch (_: RuntimeException) { /* Whatever goes wrong in the app that has the file is thrown here. */ throw NotSent(R.string.cant_open) }
    }

    /** The middle of a photo, as a face: a square, and no larger than anyone sees it. */
    suspend fun face(from: Uri): File = withContext(Dispatchers.IO) {
        try {
            val whole = ImageDecoder.decodeBitmap(ImageDecoder.createSource(context.contentResolver, from)) { decoder, info, _ ->
                val by = min(1f, FACE.toFloat() / min(info.size.width, info.size.height)); val w = max(1, (info.size.width * by).roundToInt()); val h = max(1, (info.size.height * by).roundToInt()); val side = min(w, h)
                decoder.setTargetSize(w, h); decoder.crop = android.graphics.Rect((w - side) / 2, (h - side) / 2, (w + side) / 2, (h + side) / 2); decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE; decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
            }
            // JPEG has nothing that can be seen through, and would make it black.
            val solid = if (!whole.hasAlpha()) whole else Bitmap.createBitmap(whole.width, whole.height, Bitmap.Config.ARGB_8888).also { to -> android.graphics.Canvas(to).apply { drawColor(android.graphics.Color.WHITE); drawBitmap(whole, 0f, 0f, null) } }
            new(".jpg").also { file -> file.outputStream().use { if (!solid.compress(Bitmap.CompressFormat.JPEG, 88, it)) throw IOException() } }
        } catch (stopped: CancellationException) { throw stopped } catch (_: IOException) { throw NotSent(R.string.cant_open) } catch (_: RuntimeException) { throw NotSent(R.string.cant_open) } catch (_: OutOfMemoryError) { throw NotSent(R.string.cant_open) }
    }

    /** Null: as a photo nobody could see anything of it, so it goes as a file. */
    private suspend fun photo(one: Picked, from: File): Parcel? {
        val longest = if (one.how == Picked.How.Camera) 1_600 else 2_560; var strange = false
        val bitmap = try {
            ImageDecoder.decodeBitmap(ImageDecoder.createSource(from)) { decoder, info, _ ->
                val w = info.size.width; val h = info.size.height; strange = max(w, h) > 20 * min(w, h) || w < 50 && h < 50; val by = min(1f, longest.toFloat() / max(w, h))
                decoder.setTargetSize(max(1, (w * by).roundToInt()), max(1, (h * by).roundToInt())); decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE; decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
            }
        } catch (_: ImageDecoder.DecodeException) { return null }
        if (strange) return null
        withContext(Dispatchers.Main) { one.preview = bitmap.small() }
        val clear = bitmap.hasAlpha() && clear(bitmap); val file = new()
        file.outputStream().use { if (!bitmap.compress(if (clear) Bitmap.CompressFormat.PNG else Bitmap.CompressFormat.JPEG, 80, it)) throw IOException() }
        return Parcel(file, MessageMedia(photo = MessagePhoto(photo(bitmap.width, bitmap.height, file, if (clear) Photo.Format.FORMAT_PNG else Photo.Format.FORMAT_JPEG))))
    }
    private fun photo(w: Int, h: Int, file: File, format: Photo.Format) = Photo(date = System.currentTimeMillis() / 1000, sizes = listOf(PhotoSize(type = "f", w = w, h = h, size = file.length().toInt())), format = format)

    /** Many pictures could have parts that one can see through, and few have. */
    private fun clear(bitmap: Bitmap): Boolean { val line = IntArray(bitmap.width); for (y in 0 until bitmap.height) { bitmap.getPixels(line, 0, bitmap.width, 0, y, bitmap.width, 1); if (line.any { it ushr 24 < 250 }) return true }; return false }
    private fun Bitmap.small(): Bitmap { val by = min(1f, 400f / min(width, height)); return if (by == 1f) this else Bitmap.createScaledBitmap(this, max(1, (width * by).roundToInt()), max(1, (height * by).roundToInt()), true) }

    /** Null: the phone can't read it, so it goes as a file. */
    private suspend fun video(one: Picked, original: File, words: Words, begun: () -> Unit): Parcel? {
        // What is seen of it comes first, and making it small takes a while.
        var file = original; quick(one, original, words); withContext(Dispatchers.Main) { one.waiting = original; begun() }
        // If the app was ended in the middle of it more than once, it may be this that ends it.
        if (one.tries > TRIES) return made(one, original, words)
        new(".mp4").let { to ->
            var made = false
            try { made = studio.withPermit { val job = currentCoroutineContext()[Job]!!; Shrink(original, to, if (one.how == Picked.How.Camera) Shrink.Camera else Shrink.Other, { job.isActive }) { part -> if (part - (one.part ?: -1f) > 0.01f) one.part = part }.run() != null }; if (made) file = to } finally { if (!made) to.delete(); one.part = null }
        }
        if (file == original) return made(one, original, words)
        // Whoever asked takes the original away once something else goes in its place.
        var ready: Parcel? = null
        try { ready = made(one, file, words) } finally { if (ready == null) file.delete() }
        return ready ?: made(one, original, words)
    }

    /** A picture of it for the one who picked it. */
    private suspend fun quick(one: Picked, file: File, words: Words) {
        val about = MediaMetadataRetriever()
        try {
            about.setDataSource(file.path); val length = about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toIntOrNull() ?: 0; val frame = doors.withPermit { about.getScaledFrameAtTime(min(1_000L, length.toLong()) * 1_000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 640, 640) } ?: return
            withContext(Dispatchers.Main) { one.video = true; one.preview = frame.small(); one.under = words.length((length + 500) / 1000) }
        } catch (_: RuntimeException) {} finally { about.release() }
    }

    private suspend fun made(one: Picked, file: File, words: Words): Parcel? {
        val about = MediaMetadataRetriever()
        try {
            about.setDataSource(file.path); fun number(key: Int) = about.extractMetadata(key)?.toIntOrNull() ?: 0
            val turned = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION) % 180 != 0; val a = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH); val b = number(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT); val w = if (turned) b else a; val h = if (turned) a else b; val length = number(MediaMetadataRetriever.METADATA_KEY_DURATION)
            if (w <= 0 || h <= 0) return null
            val picture = doors.withPermit { about.getFrameAtTime(min(1_000L, length.toLong()) * 1_000)?.let { frame -> val by = min(1f, 1_280f / max(frame.width, frame.height)); if (by == 1f) frame else Bitmap.createScaledBitmap(frame, max(1, (frame.width * by).roundToInt()), max(1, (frame.height * by).roundToInt()), true) } }
            val first = picture?.let { new().also { out -> out.outputStream().use { stream -> it.compress(Bitmap.CompressFormat.JPEG, 80, stream) } } }
            withContext(Dispatchers.Main) { one.video = true; one.preview = picture?.small(); one.under = words.length((length + 500) / 1000) }
            return Parcel(file, MessageMedia(video = MessageVideo(Video(
                date = System.currentTimeMillis() / 1000, w = w, h = h, duration = max(1, (length + 500) / 1000), size = file.length().toInt(), photo = first?.let { photo(picture.width, picture.height, it, Photo.Format.FORMAT_JPEG) },
                has_audio = about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO) != null,
            ))), first)
        } catch (stopped: CancellationException) { throw stopped } catch (_: RuntimeException) { return null } finally { about.release() }
    }

    private fun document(file: File, name: String, type: String) = Parcel(file, MessageMedia(document = MessageDocument(Document(file_name = name, mime_type = type.ifBlank { "application/octet-stream" }, size = file.length().toInt(), date = System.currentTimeMillis() / 1000))))

    private suspend fun copy(from: Uri): File = coroutineScope {
        // Opening it can mean that the other app gets it from somewhere first, and waiting for that notices nothing.
        val signal = CancellationSignal(); val stop = launch(start = CoroutineStart.UNDISPATCHED) { try { awaitCancellation() } finally { signal.cancel() } }
        val to = new(); var done = false
        try {
            (context.contentResolver.openAssetFileDescriptor(from, "r", signal)?.createInputStream() ?: throw IOException()).use { read -> to.outputStream().use { write -> val part = ByteArray(256 * 1024); var all = 0L; while (true) { val count = read.read(part); if (count < 0) break; all += count; if (all > MOST) throw NotSent(R.string.too_large); write.write(part, 0, count); ensureActive() }; if (all == 0L) throw NotSent(R.string.empty_file) } }
            done = true; to
        } catch (_: OperationCanceledException) { ensureActive(); throw IOException() } finally { stop.cancel(); if (!done) to.delete() }
    }

    /** What nobody sent the last time, and no chat keeps. */
    fun tidy(kept: Set<String>) { val old = System.currentTimeMillis() - 3_600_000; folder.listFiles().orEmpty().forEach { if (it.name !in kept && it.lastModified() < old) it.delete() } }
    /** One that waited in a chat since the last time. Null: it is gone. */
    fun again(how: Picked.How, name: String, under: String, video: Boolean, file: String, first: String?, media: MessageMedia): Picked? {
        // It was still being made smaller. In the place of its picture stands how often.
        if (media == MessageMedia()) return File(folder, file).takeIf { it.isFile }?.let { original -> Picked(Uri.EMPTY, how).also { it.name = name; it.under = under; it.video = video; it.waiting = original; it.tries = (first?.toIntOrNull() ?: 1) + 1 } }
        val parcel = Parcel(File(folder, file).takeIf { it.isFile } ?: return null, media, first?.let { File(folder, it) }?.takeIf { it.isFile })
        return Picked(Uri.EMPTY, how).also { one ->
            one.name = name; one.under = under; one.video = video; one.parcel = parcel
            if (media.photo != null || parcel.first != null) one.preview = try { ImageDecoder.decodeBitmap(ImageDecoder.createSource(parcel.first ?: parcel.file)) { decoder, info, _ -> val by = min(1f, 400f / min(info.size.width, info.size.height)); decoder.setTargetSize(max(1, (info.size.width * by).roundToInt()), max(1, (info.size.height * by).roundToInt())); decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE } } catch (_: IOException) { null } catch (_: RuntimeException) { null }
        }
    }
    fun tidy() { val old = System.currentTimeMillis() - 24 * 3_600_000; for (name in FOLDERS) File(context.cacheDir, name).listFiles().orEmpty().forEach { if (it.lastModified() < old) it.delete() } }
    /** All of it: someone signs out. */
    fun clear() { for (name in FOLDERS) File(context.cacheDir, name).deleteRecursively(); folder.deleteRecursively() }

    private companion object { val FOLDERS = listOf(/* What older versions left. */ "outgoing", "camera", "shared"); const val MOST = 500_000_000L; const val VIDEO = "video/mp4"; const val TRIES = 2; /** Pixels. */ const val FACE = 640 }
}
