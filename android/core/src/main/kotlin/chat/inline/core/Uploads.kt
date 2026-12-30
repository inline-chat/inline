package chat.inline.core

import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Engine
import chat.inline.core.engine.Link
import chat.inline.core.engine.NoAnswer
import chat.inline.core.engine.Refusal
import chat.inline.protocol.CreateUploadInput
import chat.inline.protocol.FinishUploadInput
import chat.inline.protocol.InputMedia
import chat.inline.protocol.InputMediaDocument
import chat.inline.protocol.InputMediaPhoto
import chat.inline.protocol.InputMediaVideo
import chat.inline.protocol.InputMediaVoice
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.Method
import chat.inline.protocol.Photo
import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcResult
import chat.inline.protocol.SaveUploadPartInput
import chat.inline.protocol.UploadComplete
import chat.inline.protocol.UploadKind
import chat.inline.protocol.UploadVideoMetadata
import chat.inline.protocol.UploadVoiceMetadata
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.security.MessageDigest
import kotlin.math.max
import kotlin.math.min
import kotlin.random.Random
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import okio.ByteString
import okio.ByteString.Companion.toByteString

/** The server won't have this file, now or later. */
class NotTaken : Exception("the file isn't taken")

/** What was to go on to another chat is deleted by now. */
class Gone : Exception("nothing is left of it")

/**
 * Brings files to the server in pieces, over the connection that is there. Whatever gets lost on the way is asked for or
 * sent once more, and after a new start of the app it goes on with what is missing.
 */
internal class Uploads(private val engine: Engine, private val disk: CoroutineDispatcher, private val clock: () -> Long, private val random: Random) {
    /** The same number is the same upload, also after a new start. */
    suspend fun bring(number: Long, media: MessageMedia, file: File, first: File?, progress: (Float) -> Unit): UploadComplete {
        val video = media.video?.video; val document = media.document?.document; val voice = media.voice?.voice; val photo = media.photo?.photo
        // A video that comes without its picture is still a video.
        val picture = first?.let { try { bring(number, 1, Load(it, UploadKind.UPLOAD_KIND_PHOTO, "first.jpg", "image/jpeg")) {}.file_unique_id } catch (_: NotTaken) { null } }
        val load = when {
            photo != null -> if (photo.format == Photo.Format.FORMAT_PNG) Load(file, UploadKind.UPLOAD_KIND_PHOTO, "photo.png", "image/png") else Load(file, UploadKind.UPLOAD_KIND_PHOTO, "photo.jpg", "image/jpeg")
            video != null -> Load(file, UploadKind.UPLOAD_KIND_VIDEO, "video.mp4", "video/mp4", picture, UploadVideoMetadata(video.w, video.h, video.duration, video.is_animated == true, video.has_audio))
            voice != null -> Load(file, UploadKind.UPLOAD_KIND_VOICE, if (voice.mime_type == "audio/ogg") "voice.ogg" else "voice.m4a", voice.mime_type, voice = UploadVoiceMetadata(voice.duration, voice.waveform))
            document != null -> Load(file, UploadKind.UPLOAD_KIND_DOCUMENT, document.file_name.ifBlank { "file" }, document.mime_type.ifBlank { "application/octet-stream" }, picture)
            else -> throw NotTaken()
        }
        return bring(number, 0, load, progress)
    }

    private class Load(val file: File, val kind: UploadKind, name: String, val type: String, val first: String? = null, val video: UploadVideoMetadata? = null, val voice: UploadVoiceMetadata? = null) {
        val size = file.length()
        /** The server reads `%` as the start of a sign that is written in numbers, and won't have what looks like a folder. */
        val name = name.replace('\\', '_').replace('/', '_').replace("\u0000", "").take(200).replace("%", "%25").let { if (it == "." || it == "..") "file" else it }
    }

    /** One upload can be over for the server, such as after a day, and then a new one takes its place. */
    private class Over : Exception()

    private suspend fun bring(number: Long, part: Int, load: Load, progress: (Float) -> Unit): UploadComplete {
        if (load.size == 0L) throw NotTaken()
        val sum = withContext(disk) { sum(load.file) }
        // What the server knows it by. The first ones are the same after a new start, so that it goes on where it was.
        for (time in 0 until TRIES) try { return once(ByteBuffer.allocate(16).putLong(number).putInt(part).putInt(if (time < 2) time else random.nextInt()).array().toByteString(), sum, load, progress) } catch (_: Over) {}
        throw NotTaken()
    }

    private suspend fun once(id: ByteString, sum: ByteString, load: Load, progress: (Float) -> Unit): UploadComplete {
        val input = CreateUploadInput(client_upload_id = id, file_name = load.name, mime_type = load.type, byte_count = load.size, sha256 = sum, kind = load.kind, thumbnail_file_unique_id = load.first, video = load.video, voice = load.voice)
        // A small file goes along with the question, and then that is all. After a lost answer it is asked without.
        val small = if (load.size <= SMALL) try { online(); engine.call(RpcCall(Method.CREATE_UPLOAD, createUpload = input.copy(inline_data = read(load, 0, load.size.toInt()))), again = false) } catch (_: ConnectionLost) { null } catch (_: NoAnswer) { null } catch (refusal: Refusal) { if (refusal.passing) null else throw Over() } else null
        val made = (small ?: ask(RpcCall(Method.CREATE_UPLOAD, createUpload = input))).createUpload ?: throw NotTaken()
        made.complete?.let { return it }
        val part = made.part_size.toLong(); if (part <= 0) throw NotTaken()
        val has = made.accepted_parts.toHashSet(); val grain = made.piece_granularity?.takeIf { it in 1..PIECE && PIECE % it == 0 } ?: 0
        var missing = (0 until made.part_count).filter { it !in has }; var rounds = 0; var waited = 0
        while (true) {
            send(made.upload_id, load, part, grain, missing, progress)
            val end = ask(RpcCall(Method.FINISH_UPLOAD, finishUpload = FinishUploadInput(made.upload_id, load.first, load.size))).finishUpload ?: throw NotTaken()
            end.complete?.let { return it }
            missing = end.missing?.part_indices.orEmpty()
            when {
                missing.isNotEmpty() -> if (++rounds > 3) throw Over()
                end.processing != null -> { val wait = end.processing!!.retry_after_seconds.coerceIn(1, 30); waited += wait; if (waited > LONGEST_WAIT) throw Over(); delay(wait * 1000L) }
                end.failed?.retryable == true -> throw Over()
                else -> throw NotTaken()
            }
        }
    }

    private class Piece(val part: Int, val from: Long, val until: Long)

    /**
     * More at once while the answers are quick, and less when they aren't: on a slow connection a message has to get through
     * in between, and the sign that it is still alive. [grain]: pieces of a part are a multiple of it, or 0 if a part goes whole.
     */
    private suspend fun send(upload: ByteString, load: Load, part: Long, grain: Int, missing: List<Int>, progress: (Float) -> Unit) {
        val left = ArrayDeque<Piece>(); for (index in missing) left += Piece(index, index * part, min(index * part + part, load.size))
        var size = if (grain > 0) PIECE.toLong() else part; var width = 1; var tries = 0
        while (left.isNotEmpty()) {
            progress(1f - left.sumOf { it.until - it.from }.toFloat() / load.size)
            val some = ArrayList<Piece>()
            while (some.size < width && left.isNotEmpty()) { val next = left.removeFirst(); val end = min(next.from + size, next.until); some += Piece(next.part, next.from, end); if (end < next.until) left.addFirst(Piece(next.part, end, next.until)) }
            online(); val began = clock()
            val trouble = coroutineScope { some.map { async { save(upload, load, part, grain > 0, it) } }.awaitAll() }
            if (trouble.any { it is Refusal && !it.passing }) throw Over()
            val failed = trouble.filterNotNull(); val took = clock() - began
            if (failed.isEmpty()) {
                tries = 0
                if (took < 1_000) { if (grain > 0 && size < PIECE) size *= 2 else width = min(width * 2, 16) } else if (took > 3_000) { if (width > 1) width /= 2 else if (size / 2 >= max(grain, 1) && grain > 0) size /= 2 }
                continue
            }
            for (i in some.indices.reversed()) if (trouble[i] != null) left.addFirst(some[i])
            width = 1; if (grain > 0) size = max(size / 4, grain.toLong())
            val refusal = failed.firstNotNullOfOrNull { it as? Refusal }
            if (refusal != null && ++tries > PATIENCE) throw Over()
            delay(max(if (refusal != null) min(3 * tries, 30) else 1, refusal?.retryAfterSeconds ?: 0) * 1000L)
        }
        progress(1f)
    }

    private suspend fun save(upload: ByteString, load: Load, part: Long, pieces: Boolean, piece: Piece): CallFailed? = try {
        engine.call(RpcCall(Method.SAVE_UPLOAD_PART, saveUploadPart = SaveUploadPartInput(upload, piece.part, read(load, piece.from, (piece.until - piece.from).toInt()), if (pieces) (piece.from - piece.part * part).toInt() else null)), again = false); null
    } catch (trouble: CallFailed) { trouble }

    private suspend fun online() { engine.link.first { it == Link.Online } }

    /** Until there is an answer: each of these calls can be asked twice. */
    private suspend fun ask(call: RpcCall): RpcResult {
        var tries = 0
        while (true) {
            online()
            try { return engine.call(call) } catch (trouble: CallFailed) {
                if (trouble !is Refusal) { delay(1_000); continue }
                if (!trouble.passing) throw Over()
                // Too many at once passes for sure.
                if (++tries > PATIENCE) throw Over()
                delay(max(min(3 * tries, 30), trouble.retryAfterSeconds) * 1000L)
            }
        }
    }

    private suspend fun read(load: Load, from: Long, size: Int): ByteString = withContext(disk) { RandomAccessFile(load.file, "r").use { it.seek(from); ByteArray(size).also(it::readFully).toByteString() } }
    private fun sum(file: File): ByteString = file.inputStream().use { from -> val all = MessageDigest.getInstance("SHA-256"); val some = ByteArray(256 * 1024); while (true) { val read = from.read(some); if (read < 0) break; all.update(some, 0, read) }; all.digest().toByteString() }

    private companion object { const val TRIES = 4; const val PATIENCE = 20; const val SMALL = 256 * 1024L; const val PIECE = 128 * 1024; const val LONGEST_WAIT = 600 }
}

/** How a message names what the server has now. */
internal fun UploadComplete.named(): InputMedia? = when {
    photo != null -> InputMedia(photo = InputMediaPhoto(photo!!.id)); video != null -> InputMedia(video = InputMediaVideo(video!!.id))
    document != null -> InputMedia(document = InputMediaDocument(document!!.id)); voice != null -> InputMedia(voice = InputMediaVoice(voice!!.id)); else -> null
}
