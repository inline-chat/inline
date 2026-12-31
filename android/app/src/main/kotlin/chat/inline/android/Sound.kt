package chat.inline.android

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.PlaybackParams
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/** The voice message [id] is played, or was stopped in the middle: how much of it is over, and the time that says so. */
class Played(val id: String, val at: Float, val time: String, val on: Boolean)

/** Plays voice messages, one at a time. It goes on when the chat is left. All of it on the main thread. */
class Sound(context: Context, private val work: CoroutineScope, private val length: (Int) -> String) {
    private val _now = MutableStateFlow<Played?>(null)
    val now: StateFlow<Played?> = _now.asStateFlow()
    /** How fast. It stays for the next one. */
    var speed = 1f; private set
    private var player: MediaPlayer? = null; private var id = ""; private var clock: Job? = null
    private val audio = context.getSystemService(AudioManager::class.java)
    private val voice = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build()
    // Someone calls, or another app plays something.
    private val alone = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(voice).setOnAudioFocusChangeListener { if (it < 0) pause() }.build()

    /** False if the phone can't play it. */
    fun play(id: String, file: File): Boolean {
        stop()
        val new = MediaPlayer()
        try { new.setAudioAttributes(voice); new.setDataSource(file.path); new.prepare() } catch (_: Exception) { new.release(); return false }
        new.setOnCompletionListener { stop() }; new.setOnErrorListener { _, _, _ -> stop(); true }
        player = new; this.id = id; go(); return true
    }
    /** Goes on with it, or stops in the middle. False: it isn't the one that is loaded. */
    fun turn(id: String): Boolean { if (player == null || this.id != id) return false; if (_now.value?.on == true) pause() else go(); return true }
    /** The same one has another name from now on. */
    fun became(old: String, new: String) { if (player != null && id == old) { id = new; say(_now.value?.on == true) } }
    fun seek(id: String, to: Float) { val player = player?.takeIf { this.id == id } ?: return; player.seekTo((player.duration * to).toLong(), MediaPlayer.SEEK_CLOSEST); say(_now.value?.on == true, to) }
    fun speed(new: Float) { speed = new; if (_now.value?.on == true) player?.playbackParams = PlaybackParams().setSpeed(new) }

    private fun go() {
        val player = player ?: return; if (audio.requestAudioFocus(alone) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) return
        // Setting the speed starts it as well.
        try { player.playbackParams = PlaybackParams().setSpeed(speed); player.start() } catch (_: Exception) { stop(); return }
        say(true); clock?.cancel(); clock = work.launch(Dispatchers.Main) { while (isActive) { delay(40); if (this@Sound.player !== player) break; say(true) } }
    }
    private fun pause() { clock?.cancel(); val player = player ?: return; try { player.pause() } catch (_: IllegalStateException) {}; say(false); /* The music goes on. */ audio.abandonAudioFocusRequest(alone) }
    fun stop() { clock?.cancel(); clock = null; player?.release(); player = null; _now.value = null; audio.abandonAudioFocusRequest(alone) }

    private fun say(on: Boolean, at: Float? = null) {
        val player = player ?: return; val whole = player.duration.coerceAtLeast(1); val where = at ?: (player.currentPosition.toFloat() / whole)
        _now.value = Played(id, where.coerceIn(0f, 1f), length((whole * where / 1000).toInt()), on)
    }
}
