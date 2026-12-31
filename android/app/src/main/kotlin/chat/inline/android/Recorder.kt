package chat.inline.android

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.media.MediaMetadataRetriever
import android.media.MediaRecorder
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import chat.inline.core.Parcel
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.MessageVoice
import chat.inline.protocol.Voice
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okio.ByteString.Companion.toByteString
import java.io.File
import java.io.IOException
import java.util.UUID
import kotlin.math.pow
import kotlin.math.roundToInt

/** A voice message that isn't sent yet. [loud]: how loud it is from its beginning to its end, as all of our apps draw it. */
class Spoken(val file: File, val millis: Long, val loud: ByteArray) {
    fun parcel() = Parcel(file, MessageMedia(voice = MessageVoice(Voice(date = System.currentTimeMillis() / 1000, duration = maxOf(1, ((millis + 999) / 1000).toInt()), size = file.length().toInt(), mime_type = "audio/mp4", waveform = loud.toByteString()))))
}

/**
 * Records voice messages, one at a time. The phone's microphone gives an app silence once nobody looks at it, or when someone
 * calls, so it ends then, and what is there waits in the chat until the person sends it. All of it on the main thread, except
 * for what the phone takes its time for.
 */
class Recorder(private val context: Context, private val work: CoroutineScope, /** Whatever the app itself plays. */ private val hush: () -> Unit) {
    /** What is being recorded, for this chat. */
    @Stable class Live(internal val into: Writing, /** What to do with it when it ends by itself. */ internal val done: (Spoken) -> Unit) {
        /** Nobody has to hold the button any more. */
        var free by mutableStateOf(false)
        var millis by mutableLongStateOf(0L); internal set
        /** One for every 40 milliseconds. */
        val loud = mutableStateListOf<Byte>()
        internal var file: File? = null; internal var clock: Job? = null
    }
    private val _live = mutableStateOf<Live?>(null)
    val live: Live? get() = _live.value

    /** What is recorded, until it is sent. */
    val folder get() = File(context.filesDir, FOLDER)
    private val audio = context.getSystemService(AudioManager::class.java)
    // Starting and ending take a tenth of a second each, and one mustn't overtake the other.
    private val order = Dispatchers.IO.limitedParallelism(1)
    private var recorder: MediaRecorder? = null
    // Another app plays something, or someone calls: Android says it in this way without a permission to know about calls.
    private val alone = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE).setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setOnAudioFocusChangeListener { if (it < 0) keep() }.build()
    private val heard = object : AudioManager.AudioRecordingCallback() {
        override fun onRecordingConfigChanged(all: List<AudioRecordingConfiguration>) { if (all.any { it.isClientSilenced }) keep() }
    }

    /** Someone is on the phone, and it has the microphone. */
    val taken get() = audio.mode == AudioManager.MODE_IN_CALL || audio.mode == AudioManager.MODE_IN_COMMUNICATION

    /** [failed]: the phone doesn't do it. Does nothing while one is being recorded. */
    fun start(into: Writing, done: (Spoken) -> Unit, failed: () -> Unit): Live? {
        if (_live.value != null) return null
        hush(); audio.requestAudioFocus(alone); val live = Live(into, done); _live.value = live
        live.clock = work.launch(Dispatchers.Main) {
            val began = try { withContext(order) { begin(live) } } catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) {
                // Also when it was ended meanwhile: nobody waits for this then.
                Log.w("Inline", "recording: ${trouble.javaClass.simpleName}"); if (_live.value === live) { over(); failed() }; return@launch
            }
            while (isActive) {
                delay(EVERY); val loudest = withContext(order) { try { recorder?.maxAmplitude ?: 0 } catch (_: RuntimeException) { 0 } }
                live.millis = SystemClock.elapsedRealtime() - began; live.loud += loud(loudest)
            }
        }
        return live
    }

    private fun begin(live: Live): Long {
        val file = File(folder.apply { mkdirs() }, "${UUID.randomUUID()}.m4a"); live.file = file
        val new = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else @Suppress("DEPRECATION") MediaRecorder()
        try {
            new.setAudioSource(MediaRecorder.AudioSource.MIC); new.setPrivacySensitive(true); new.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4); new.setAudioEncoder(MediaRecorder.AudioEncoder.AAC); new.setAudioChannels(1); new.setAudioSamplingRate(44_100); new.setAudioEncodingBitRate(40_000)
            new.setMaxDuration(LONGEST); new.setMaxFileSize(LARGEST); new.setOutputFile(file)
            new.setOnErrorListener { _, _, _ -> keep() }; new.setOnInfoListener { _, what, _ -> if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED || what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) keep() }
            new.registerAudioRecordingCallback(context.mainExecutor, heard); new.prepare(); new.start()
        } catch (trouble: Exception) { new.release(); file.delete(); throw trouble }
        recorder = new; return SystemClock.elapsedRealtime()
    }

    private fun over() { _live.value?.clock?.cancel(); _live.value = null; audio.abandonAudioFocusRequest(alone) }

    /** Ends it. Null: there is nothing in it, or it was shorter than anyone can say something. */
    suspend fun end(): Spoken? {
        val live = _live.value ?: return null; val loud = live.loud.toByteArray(); over()
        return withContext(NonCancellable + order) {
            val file = close(live) ?: return@withContext null
            val millis = length(file); if (millis < SHORTEST) { file.delete(); null } else Spoken(file, millis, few(loud))
        }
    }
    /** Ends it, and it is as if it had never been. */
    fun drop() { val live = _live.value ?: return; over(); work.launch(order) { close(live)?.delete() } }
    /** Ends it, and leaves it in the chat to be heard and sent. */
    fun keep() { val live = _live.value ?: return; work.launch(Dispatchers.Main) { if (_live.value === live) end()?.let(live.done) } }

    /** What is there of it, if the phone could make something of it. */
    private fun close(live: Live): File? {
        val old = recorder ?: return null; recorder = null
        // It has nothing to say when it was only just begun, and says so in this way.
        val whole = try { old.unregisterAudioRecordingCallback(heard); old.stop(); true } catch (_: RuntimeException) { false } finally { old.release() }
        return live.file?.let { if (whole) it else { it.delete(); null } }
    }

    private fun length(file: File): Long { val about = MediaMetadataRetriever(); return try { about.setDataSource(file.path); about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0 } catch (_: RuntimeException) { 0 } finally { about.release() } }

    /** Those that no chat has any more. */
    fun tidy(kept: Set<String>) { folder.listFiles().orEmpty().forEach { if (it.name !in kept && System.currentTimeMillis() - it.lastModified() > 60_000) it.delete() } }

    companion object {
        const val FOLDER = "voice"
        private const val EVERY = 40L; private const val SHORTEST = 500L; private const val LONGEST = 30 * 60_000; private const val LARGEST = 19_000_000L
        /** How many the server gets of each. */
        internal const val BARS = 96
        /** From the phone's 0 to 32767, as the iPhone has it: quiet talk is seen as well. */
        internal fun loud(it: Int): Byte = if (it <= 33) 0 else (255 * (it.coerceAtMost(32_767) / 32_767.0).pow(0.55)).roundToInt().toByte()
        /** The loudest of each part, or some of them more than once if there are few. */
        internal fun few(all: ByteArray, count: Int = BARS): ByteArray {
            if (all.isEmpty()) return ByteArray(count)
            return ByteArray(count) { i -> val from = i * all.size / count; val until = maxOf(from + 1, (i + 1) * all.size / count); (from until until).maxOf { all[it].toInt() and 0xFF }.toByte() }
        }
    }
}
