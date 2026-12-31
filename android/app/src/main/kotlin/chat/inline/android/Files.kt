package chat.inline.android

import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.buffer
import okio.sink

/** A file that a message has. [id] is the server's name for it, and [url] where it is now. [renew] asks for a new address. */
class Wanted(val id: String, val name: String, val url: String?, val renew: suspend () -> String?)

/** Gets the files of messages when someone asks for them, and keeps them in the cache under their own names, so that other apps know what they are. */
class Files(private val folder: () -> File, private val http: () -> OkHttpClient, private val work: CoroutineScope) {
    private val files by lazy { File(folder(), "files") }
    private val jobs = HashMap<String, Deferred<File?>>()
    private val _going = MutableStateFlow(emptyMap<String, Float>())
    /** How much of each has come, by the server's names for them. */
    val going: StateFlow<Map<String, Float>> = _going.asStateFlow()
    /** Goes up when a file came or went. */
    private val _changed = MutableStateFlow(0); val changed: StateFlow<Int> = _changed.asStateFlow()

    init { work.launch(Dispatchers.IO) { tidy(first = true) } }

    private fun place(id: String, name: String) = File(File(files, digest(id).take(32)), safe(name))
    fun here(id: String, name: String): File? = place(id, name).takeIf { it.isFile }

    /** Null when it can't be had now, or when someone stopped it. */
    suspend fun get(wanted: Wanted): File? {
        here(wanted.id, wanted.name)?.let { it.parentFile?.setLastModified(System.currentTimeMillis()); return it }
        val job = synchronized(jobs) { halted -= wanted.id; jobs.getOrPut(wanted.id) { work.async(Dispatchers.IO) { try { load(wanted) } finally { synchronized(jobs) { jobs -= wanted.id }; _going.update { it - wanted.id }; _changed.update { it + 1 } } } } }
        return try { job.await() } catch (stopped: CancellationException) { if (job.isCancelled) null else throw stopped }
    }
    fun stop(id: String) { synchronized(jobs) { halted += id; jobs[id] }?.cancel() }
    private val halted = HashSet<String>()
    /** Whether someone stopped it the last time. */
    fun stopped(id: String) = synchronized(jobs) { id in halted }

    private suspend fun load(wanted: Wanted): File? {
        _going.update { it + (wanted.id to 0f) }; val to = place(wanted.id, wanted.name)
        fetch(http(), wanted.url, wanted.renew, LARGEST, to) { part -> _going.update { it + (wanted.id to part) } }
        return to.takeIf { it.isFile }?.also { it.parentFile?.setLastModified(System.currentTimeMillis()); if (came.addAndGet(it.length()) > OFTEN) { came.set(0); tidy() } }
    }

    /** One of ours that is on the server now, so that nobody gets back what was here all the time. */
    fun keep(id: String, name: String, file: File) { val to = place(id, name); if (!to.isFile && put(file, to)) _changed.update { it + 1 } }

    /** The ones that weren't asked for for longest go first. */
    private fun tidy(first: Boolean = false) {
        // One that is on its way is left alone, and so is what is left of another, until the app begins anew.
        val busy = synchronized(jobs) { jobs.keys.mapTo(HashSet()) { digest(it).take(32) } }; var room = MOST; var gone = false
        files.listFiles().orEmpty().sortedByDescending { it.lastModified() }.forEach { one -> room -= one.listFiles().orEmpty().sumOf { it.length() }; if (one.name in busy) return@forEach; if (room < 0) { one.deleteRecursively(); gone = true } else if (first) one.listFiles().orEmpty().forEach { if (it.name.startsWith(PART)) it.delete() } }
        if (gone) _changed.update { it + 1 }
    }
    /** How much came since that was done the last time. */
    private val came = AtomicLong()
    fun size() = files.whole()
    /** Of the account that is leaving, or since someone wants the room. */
    fun clear() { synchronized(jobs) { jobs.values.toList() }.forEach { it.cancel() }; files.deleteRecursively(); _changed.update { it + 1 } }

    companion object {
        private const val LARGEST = 520_000_000L; private const val MOST = 1_000_000_000L; private const val OFTEN = 100_000_000L; private const val PART = ".part"

        /** Whoever sends a file picks its name. This way it can't be one of another file. */
        fun digest(name: String) = MessageDigest.getInstance("SHA-256").digest(name.toByteArray()).joinToString("") { "%02x".format(it) }
        /** A name that stays in its folder, and that every phone can write. The end stays: it says what kind of file it is. */
        fun safe(name: String): String { val clean = name.map { if (it in "/\\:*?\"<>|" || it.isISOControl()) '_' else it }.joinToString("").trim().trimStart('.').ifEmpty { "file" }; return if (clean.toByteArray().size <= 200) clean else { val end = clean.substringAfterLast('.', "").take(12); var head = clean.take(180); while (head.toByteArray().size > 180) head = head.dropLast(1); if (end.isEmpty()) head else "$head.$end" } }

        /** Whether the server won't give out what an address of its leads to any more, or not for much longer. They are good for a week. */
        fun over(url: String, now: Long = System.currentTimeMillis() / 1000): Boolean {
            fun value(name: String) = Regex("[?&]$name=([^&]+)").find(url)?.groupValues?.get(1)
            val until = value("exp")?.toLongOrNull() ?: value("X-Amz-Date")?.let { date -> try { Instant.from(DateTimeFormatter.ofPattern("yyyyMMdd'T'HHmmss'Z'").withZone(ZoneOffset.UTC).parse(date)).epochSecond + (value("X-Amz-Expires")?.toLongOrNull() ?: return false) } catch (_: Exception) { null } } ?: return false
            return until < now + 300
        }

        /** Gets a file, with a new address if the old one is over. False: not now. */
        suspend fun fetch(http: OkHttpClient, url: String?, renew: suspend () -> String?, largest: Long, to: File, part: (Float) -> Unit = {}): Boolean {
            val first = url?.takeIf { !over(it) }; val code = first?.let { download(http, it, largest, to, part) } ?: GONE
            // Without a new one, the old one is tried if it wasn't yet: the phone's clock can be wrong.
            if (code == GONE) return (renew() ?: url)?.takeIf { it != first }?.let { download(http, it, largest, to, part) } == DONE
            return code == DONE
        }
        /** All of it or nothing: Android can end the app halfway, and half a file would pass for the whole one. */
        fun put(file: File, to: File): Boolean { var half: File? = null; return try { to.parentFile?.mkdirs(); half = File.createTempFile(PART, null, to.parentFile); file.copyTo(half, overwrite = true); half.renameTo(to) } catch (_: IOException) { false } finally { half?.delete() } }

        private const val DONE = 0; private const val GONE = 1; private const val NOT_NOW = 2

        private suspend fun download(http: OkHttpClient, url: String, largest: Long, to: File, part: (Float) -> Unit): Int = coroutineScope {
            val call = try { http.newCall(Request.Builder().url(url).build()) } catch (_: IllegalArgumentException) { return@coroutineScope NOT_NOW }
            // Reading waits for the network and wouldn't notice.
            val stop = launch(start = CoroutineStart.UNDISPATCHED) { try { awaitCancellation() } finally { call.cancel() } }
            try {
                call.execute().use { answer ->
                    if (answer.code in GONE_CODES) return@coroutineScope GONE
                    val whole = answer.body.contentLength()
                    // A page instead of a file comes from a network that wants someone to sign in first.
                    if (!answer.isSuccessful || whole > largest || answer.body.contentType()?.subtype == "html" && !to.name.contains(".htm", ignoreCase = true)) return@coroutineScope NOT_NOW
                    to.parentFile?.mkdirs(); val half = File.createTempFile(PART, null, to.parentFile)
                    try {
                        half.sink().buffer().use { out ->
                            val from = answer.body.source(); var had = 0L; var said = 0L
                            while (true) {
                                val read = from.read(out.buffer, 64 * 1024); if (read < 0) break; had += read; out.emitCompleteSegments(); if (had > largest) return@coroutineScope NOT_NOW
                                if (whole > 0) { val now = System.nanoTime(); if (now - said > 60_000_000) { said = now; part(had.toFloat() / whole) } }
                            }
                            if (whole >= 0 && had != whole) return@coroutineScope NOT_NOW
                        }
                        if (half.renameTo(to)) DONE else NOT_NOW
                    } finally { half.delete() }
                }
            } catch (_: IOException) { ensureActive(); NOT_NOW } finally { stop.cancel() }
        }
        private val GONE_CODES = setOf(401, 403, 404, 410)
    }
}
