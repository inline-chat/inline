package chat.inline.android

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.util.Base64
import android.util.LruCache
import chat.inline.protocol.Photo
import chat.inline.protocol.UserProfilePhoto
import chat.inline.ui.Pictures
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.ByteString
import okio.buffer
import okio.sink
import java.io.File
import java.security.MessageDigest
import kotlin.math.max
import kotlin.math.min

/** Gets photos from the server and keeps them: small ones in memory, and the files in the cache, which Android clears when the phone is full. */
class Photos(folder: () -> File, private val http: () -> OkHttpClient, private val work: CoroutineScope) : Pictures {
    /** A file on the server. [least]: how many pixels its shorter side has, if that is known. */
    private class Source(val key: String, val url: String, val least: Int?)

    private val files by lazy { File(folder(), "photos") }
    private val memory = object : LruCache<String, Bitmap>((Runtime.getRuntime().maxMemory() / 6).toInt()) { override fun sizeOf(key: String, value: Bitmap) = value.allocationByteCount }
    private val dots = LruCache<ByteString, Bitmap>(300)
    private val going = HashMap<String, Deferred<Bitmap?>>()
    /** Goes up when an account leaves. What was still on its way for it isn't kept. */
    @Volatile private var round = 0
    /** A list that is flung asks for many at once. */
    private val doors = Semaphore(6)

    init { work.launch(Dispatchers.IO) { tidy() } }

    override fun tiny(photo: Any): Bitmap? {
        val bytes = when (photo) { is Photo -> photo.sizes.firstNotNullOfOrNull { it.bytes?.takeIf { bytes -> bytes.size > 3 } }; is UserProfilePhoto -> photo.stripped_thumb; else -> null } ?: return null
        return dots[bytes] ?: dots(bytes)?.also { dots.put(bytes, it) }
    }

    override fun here(photo: Any, pixels: Int): Bitmap? = source(photo, pixels)?.let { source -> memory[source.key]?.takeIf { it.enough(source, pixels) } }
    private fun Bitmap.enough(source: Source, pixels: Int) = min(width, height) * 1.25f >= min(pixels, source.least ?: Int.MAX_VALUE)

    override suspend fun get(photo: Any, pixels: Int): Bitmap? {
        val source = source(photo, pixels) ?: return null; memory[source.key]?.takeIf { it.enough(source, pixels) }?.let { return it }
        // In the app's own scope: someone else may wait for it when whoever asked first is gone.
        val now = round; val job = synchronized(going) { val name = "${source.key} $pixels"; going.getOrPut(name) { work.async(Dispatchers.IO) { try { load(source, pixels, now) } finally { synchronized(going) { going -= name } } } } }
        return job.await()
    }

    /** The smallest one with enough pixels, or else the largest. */
    private fun source(photo: Any, pixels: Int): Source? = when (photo) {
        is Photo -> photo.sizes.filter { it.cdn_url != null && it.w > 0 && it.h > 0 }.sortedBy { min(it.w, it.h) }.let { all -> all.firstOrNull { min(it.w, it.h) >= pixels } ?: all.lastOrNull() }?.let { Source(it.file_unique_id ?: "${photo.id}-${it.type}", it.cdn_url!!, min(it.w, it.h)) }
        is UserProfilePhoto -> photo.cdn_url?.let { Source(photo.file_unique_id ?: "person-${photo.photo_id}", it, null) }
        is SpacePhoto -> Source(photo.id, photo.url, null)
        else -> null
    }

    private suspend fun load(source: Source, pixels: Int, now: Int): Bitmap? = doors.withPermit {
        try {
            if (round != now) return@withPermit null
            // Whoever sends a photo picks its name. This way it can't be one of another file.
            val file = File(files, MessageDigest.getInstance("SHA-256").digest(source.key.toByteArray()).joinToString("") { "%02x".format(it) })
            if (!file.exists() && !download(source.url, file)) return@withPermit null
            if (round != now) { file.delete(); return@withPermit null }
            file.setLastModified(System.currentTimeMillis())
            val bitmap = try { ImageDecoder.decodeBitmap(ImageDecoder.createSource(file)) { decoder, info, _ -> decoder.setTargetSampleSize(max(1, Integer.highestOneBit(max(1, min(info.size.width, info.size.height) / max(1, pixels))))) } } catch (broken: Exception) { file.delete(); throw broken }
            bitmap.also { memory.put(source.key, it) }
        } catch (_: Exception) { null }
    }

    private fun download(url: String, to: File): Boolean = http().newCall(Request.Builder().url(url).build()).execute().use { answer ->
        if (!answer.isSuccessful || answer.body.contentLength() > LARGEST) return false
        files.mkdirs(); val part = File.createTempFile("part", null, files)
        try { part.sink().buffer().use { out -> val from = answer.body.source(); while (true) { val read = from.read(out.buffer, 64 * 1024); if (read < 0) break; out.emitCompleteSegments(); if (part.length() > LARGEST) return false } }; part.renameTo(to) } finally { part.delete() }
    }

    /** The ones that weren't looked at for longest go first. */
    private fun tidy() { var room = MOST; files.listFiles().orEmpty().sortedByDescending { it.lastModified() }.forEach { room -= it.length(); if (room < 0 || it.name.startsWith("part")) it.delete() } }

    /** Of the account that is leaving. */
    fun clear() { round++; memory.evictAll(); dots.evictAll(); files.deleteRecursively() }

    companion object {
        private const val LARGEST = 40_000_000L; private const val MOST = 200_000_000L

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
