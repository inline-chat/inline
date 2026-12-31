package chat.inline.android

import android.graphics.SurfaceTexture
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMetadataRetriever
import android.media.MediaMuxer
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLExt
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.opengl.Matrix
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.SystemClock
import android.util.Log
import android.view.Surface
import java.io.File
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CancellationException
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** How large the pictures of a video are, on their longer side, and how many bits a second of it takes. */
class Small(val longest: Int, val bits: Int)

/**
 * Makes a video as small as anyone needs to watch it in a chat, with what the phone has for that. One that is small already
 * is copied as it is. Where it was taken is left out of both. It takes its time, on the thread that calls.
 */
class Shrink(private val from: File, private val to: File, private val small: Small, private val alive: () -> Boolean, private val going: (Float) -> Unit) {
    /** As it is seen, after turning it. */
    class Made(val w: Int, val h: Int)
    private class Failed(why: String) : IOException(why)

    // How long it has worked, not how late it is: Android can hold the app still in the middle of it for an hour.
    private var last = SystemClock.uptimeMillis(); private var spent = 0L; private var idle = 0L
    private fun check() {
        val now = SystemClock.uptimeMillis(); val step = (now - last).coerceAtMost(3_500); last = now; spent += step; idle += step
        if (!alive()) throw CancellationException(); if (spent > LONGEST) throw Failed("too slow"); if (idle > STUCK) throw Failed("stuck")
    }

    /** Null: the phone can't, and the video goes as it is. */
    fun run(): Made? {
        val about = MediaMetadataRetriever(); val turned: Int; val length: Long
        try { about.setDataSource(from.path); turned = about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)?.toIntOrNull() ?: 0; length = (about.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0) * 1_000 } catch (_: RuntimeException) { return null } finally { about.release() }
        val read = MediaExtractor()
        try {
            read.setDataSource(from.path); val kinds = (0 until read.trackCount).map { read.getTrackFormat(it) }
            val video = kinds.indexOfFirst { it.kind.startsWith("video/") }; val sounds = kinds.indices.filter { kinds[it].kind.startsWith("audio/") }; if (video < 0) return null
            // What else there can be is seldom, and the box of a video has no place for it.
            val sound = sounds.firstOrNull(); if (sound != null && kinds[sound].kind != MediaFormat.MIMETYPE_AUDIO_AAC) return null
            val format = kinds[video]; val w = format.number(MediaFormat.KEY_WIDTH) ?: return null; val h = format.number(MediaFormat.KEY_HEIGHT) ?: return null
            val bits = format.number(MediaFormat.KEY_BIT_RATE)?.takeIf { it > 0 } ?: if (length > 0) (from.length() * 8_000_000 / length).toInt() else Int.MAX_VALUE
            val plain = format.kind == MediaFormat.MIMETYPE_VIDEO_AVC && !format.bright; val fits = max(w, h) <= small.longest
            if (plain && fits && bits <= small.bits * 1.15) { if (copy(kinds, video, sound, turned)) return made(w, h, turned) }
            // Another kind of video says the same in fewer bits than the one that every phone can play.
            val by = min(1f, small.longest.toFloat() / max(w, h)); val size = Pair(max(2, (w * by / 2).roundToInt() * 2), max(2, (h * by / 2).roundToInt() * 2)); val most = min(small.bits.toLong(), if (plain) bits.toLong() else bits * 3L / 2).toInt().coerceAtLeast(200_000)
            var wrong: Exception? = null
            // The way that is quickest doesn't work for every video on every phone.
            for (try_ in Try.entries) {
                try { anew(read, format, video, sound, turned, size, most, length, try_); wrong = null; break } catch (stopped: CancellationException) { throw stopped } catch (trouble: Exception) { Log.w("Inline", "video, $try_: ${trouble.javaClass.simpleName} ${trouble.message}"); wrong = trouble; to.delete(); idle = 0; check() }
            }
            if (wrong != null) return null
            // Some come out larger than they went in.
            if (plain && fits && to.length() > from.length() * 0.95) { to.delete(); return if (copy(kinds, video, sound, turned)) made(w, h, turned) else null }
            return made(size.first, size.second, turned)
        } catch (stopped: CancellationException) { to.delete(); throw stopped } catch (trouble: Exception) { Log.w("Inline", "video: ${trouble.javaClass.simpleName} ${trouble.message}"); to.delete(); return null } finally { read.release() }
    }
    private enum class Try { /** As the phone would. */ First, /** With the slow one that every phone has. */ Slow }

    private fun made(w: Int, h: Int, turned: Int) = if (turned % 180 != 0) Made(h, w) else Made(w, h)
    private val MediaFormat.kind get() = getString(MediaFormat.KEY_MIME).orEmpty()
    private fun MediaFormat.number(key: String) = if (containsKey(key)) try { getInteger(key) } catch (_: ClassCastException) { getFloat(key).roundToInt() } else null
    /** More colors than an ordinary video has. */
    private val MediaFormat.bright get() = number(MediaFormat.KEY_COLOR_TRANSFER).let { it == MediaFormat.COLOR_TRANSFER_HLG || it == MediaFormat.COLOR_TRANSFER_ST2084 }

    /**
     * The same pictures and sounds, in a new box. False: it begins in the middle of what it holds, which this box can't say.
     * What comes before the beginning has a time below zero, as the first moment of sound nearly always does.
     */
    private fun copy(kinds: List<MediaFormat>, video: Int, sound: Int?, turned: Int): Boolean {
        val write = MediaMuxer(to.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4); var whole = false
        val read = MediaExtractor()
        try {
            read.setDataSource(from.path); write.setOrientationHint(turned); val places = listOfNotNull(video, sound).associateWith { read.selectTrack(it); write.addTrack(kinds[it]) }; write.start()
            val room = ByteBuffer.allocate(max(kinds.maxOf { it.number(MediaFormat.KEY_MAX_INPUT_SIZE) ?: 0 }, ROOM)); val info = MediaCodec.BufferInfo(); var done = 0L
            while (true) {
                check(); val size = read.readSampleData(room, 0); if (size < 0) break
                if (read.sampleTime < 0) { if (read.sampleTrackIndex == video) return false; read.advance(); idle = 0; continue }
                info.set(0, size, read.sampleTime, if (read.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) MediaCodec.BUFFER_FLAG_KEY_FRAME else 0); write.writeSampleData(places.getValue(read.sampleTrackIndex), room, info); done += size; going(done.toFloat() / from.length()); read.advance(); idle = 0
            }
            write.stop(); whole = true; return true
        } finally { read.release(); try { write.release() } catch (_: IllegalStateException) {}; if (!whole) to.delete() }
    }

    /** Each picture is read, drawn smaller, and written again. */
    private fun anew(read: MediaExtractor, format: MediaFormat, video: Int, sound: Int?, turned: Int, size: Pair<Int, Int>, bits: Int, length: Long, how: Try) {
        var encoder: MediaCodec? = null; var decoder: MediaCodec? = null; var canvas: Canvas? = null; var write: MediaMuxer? = null; var sounds: MediaExtractor? = null
        try {
            val rate = (format.number(MediaFormat.KEY_FRAME_RATE) ?: 30).coerceIn(1, 60)
            val into = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, size.first, size.second).apply {
                setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface); setInteger(MediaFormat.KEY_BIT_RATE, bits); setInteger(MediaFormat.KEY_FRAME_RATE, rate); setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 1)
                setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT709); setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_LIMITED); setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_SDR_VIDEO)
            }
            encoder = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC); encoder.configure(into, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            canvas = Canvas(encoder.createInputSurface(), size.first, size.second, format.number(MediaFormat.KEY_WIDTH)!!, format.number(MediaFormat.KEY_HEIGHT)!!); encoder.start()
            // It isn't turned here: whoever plays it does that.
            val out = MediaFormat(format).apply { setInteger(MediaFormat.KEY_ROTATION, 0); if (bright && Build.VERSION.SDK_INT >= 31) setInteger(MediaFormat.KEY_COLOR_TRANSFER_REQUEST, MediaFormat.COLOR_TRANSFER_SDR_VIDEO) }
            decoder = if (how == Try.Slow) MediaCodec.createByCodecName(slow(format.kind) ?: throw Failed("no slow one")) else MediaCodec.createDecoderByType(format.kind)
            decoder.configure(out, canvas.surface, null, 0)
            // One that doesn't do it says nothing, and all of it would look pale.
            if (format.bright && (Build.VERSION.SDK_INT < 31 || decoder.inputFormat.number(MediaFormat.KEY_COLOR_TRANSFER_REQUEST) != MediaFormat.COLOR_TRANSFER_SDR_VIDEO)) throw Failed("no ordinary colors")
            decoder.start(); read.selectTrack(video); read.seekTo(0, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
            write = MediaMuxer(to.path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4); write.setOrientationHint(turned)
            val info = MediaCodec.BufferInfo(); val heard = MediaCodec.BufferInfo(); val room = ByteBuffer.allocate(ROOM); var place = -1; var second = -1; var fed = false; var shown = 0; var written = 0; var sung = 0; var decoded = false; var over = false; idle = 0
            val soundFormat = sound?.let { at -> MediaExtractor().let { new -> sounds = new; new.setDataSource(from.path); new.selectTrack(at); new.getTrackFormat(at) } }
            // What is heard is written along with what is seen then, so that whoever watches it needn't have all of it first.
            fun hear(upTo: Long) { val from = sounds ?: return; while (from.sampleTrackIndex >= 0) { val time = from.sampleTime; if (time > upTo) return; if (time < 0) { from.advance(); continue }; val count = from.readSampleData(room, 0); if (count < 0) return; heard.set(0, count, time, MediaCodec.BUFFER_FLAG_KEY_FRAME); write.writeSampleData(second, room, heard); sung++; from.advance() } }
            while (!over) {
                check(); var moved = false
                if (!fed) decoder.dequeueInputBuffer(0).let { at -> if (at >= 0) { moved = true; val count = read.readSampleData(decoder.getInputBuffer(at)!!, 0); if (count < 0) { decoder.queueInputBuffer(at, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); fed = true } else { decoder.queueInputBuffer(at, 0, count, read.sampleTime, 0); read.advance() } } }
                // The encoder is emptied first: it stops taking pictures when it is full.
                while (true) {
                    val at = encoder.dequeueOutputBuffer(info, if (decoded) 10_000 else 0)
                    if (at == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) { if (place >= 0) throw Failed("changed twice"); place = write.addTrack(encoder.outputFormat); if (soundFormat != null) second = write.addTrack(soundFormat); write.start(); moved = true; continue }
                    if (at < 0) break
                    moved = true; val data = encoder.getOutputBuffer(at)!!
                    if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) info.size = 0
                    if (info.size > 0) { if (place < 0) throw Failed("nothing to write to"); data.position(info.offset); data.limit(info.offset + info.size); hear(info.presentationTimeUs); write.writeSampleData(place, data, info); written++; if (length > 0) going((info.presentationTimeUs.toFloat() / length).coerceIn(0f, 1f)) }
                    encoder.releaseOutputBuffer(at, false); if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) { over = true; break }
                }
                if (!decoded && !over) {
                    val at = decoder.dequeueOutputBuffer(info, 2_000)
                    if (at >= 0) {
                        moved = true; val time = info.presentationTimeUs; val seen = info.size > 0 && time >= 0; val end = info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0; decoder.releaseOutputBuffer(at, seen)
                        if (seen) { canvas.draw(time); shown++ }
                        if (end) { encoder.signalEndOfInputStream(); decoded = true }
                    } else if (at == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) moved = true
                }
                if (moved) idle = 0
            }
            if (written == 0 || written < shown * 0.95) throw Failed("$written of $shown pictures")
            hear(Long.MAX_VALUE); if (soundFormat != null && sung == 0) throw Failed("no sound"); write.stop()
        } finally {
            // Whichever of them is broken, the others are let go of.
            for (it in listOf<() -> Unit>({ decoder?.release() }, { encoder?.release() }, { canvas?.release() }, { write?.release() }, { sounds?.release() }, { read.unselectTrack(video) })) try { it() } catch (_: RuntimeException) {}
        }
    }

    private fun slow(kind: String) = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.firstOrNull { !it.isEncoder && it.isSoftwareOnly && kind in it.supportedTypes }?.name

    /** Where a picture goes from the one that reads it to the one that writes it. The phone's graphics make it smaller on the way. */
    private class Canvas(private val into: Surface, private val w: Int, private val h: Int, fromW: Int, fromH: Int) {
        private val display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY); private val context: android.opengl.EGLContext; private val window: android.opengl.EGLSurface
        private val thread = HandlerThread("video").apply { start() }; private val came = Semaphore(0); private val texture: SurfaceTexture; val surface: Surface
        private val program: Int; private val turn = FloatArray(16)

        init {
            EGL14.eglInitialize(display, IntArray(1), 0, IntArray(1), 0); val found = arrayOfNulls<EGLConfig>(1); val count = IntArray(1)
            EGL14.eglChooseConfig(display, intArrayOf(EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8, EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGLExt.EGL_RECORDABLE_ANDROID, 1, EGL14.EGL_NONE), 0, found, 0, 1, count, 0); if (count[0] == 0) throw Failed("no config")
            context = EGL14.eglCreateContext(display, found[0], EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0); window = EGL14.eglCreateWindowSurface(display, found[0], into, intArrayOf(EGL14.EGL_NONE), 0)
            if (!EGL14.eglMakeCurrent(display, window, window, context)) throw Failed("no canvas")
            program = GLES20.glCreateProgram(); for ((kind, text) in listOf(GLES20.GL_VERTEX_SHADER to PLACE, GLES20.GL_FRAGMENT_SHADER to COLOR)) { val shader = GLES20.glCreateShader(kind); GLES20.glShaderSource(shader, text); GLES20.glCompileShader(shader); GLES20.glAttachShader(program, shader) }
            GLES20.glLinkProgram(program); val fine = IntArray(1); GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, fine, 0); if (fine[0] == 0) throw Failed("no program"); GLES20.glUseProgram(program)
            val name = IntArray(1); GLES20.glGenTextures(1, name, 0); GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, name[0])
            for ((key, value) in listOf(GLES20.GL_TEXTURE_MIN_FILTER to GLES20.GL_LINEAR, GLES20.GL_TEXTURE_MAG_FILTER to GLES20.GL_LINEAR, GLES20.GL_TEXTURE_WRAP_S to GLES20.GL_CLAMP_TO_EDGE, GLES20.GL_TEXTURE_WRAP_T to GLES20.GL_CLAMP_TO_EDGE)) GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, key, value)
            texture = SurfaceTexture(name[0]); texture.setDefaultBufferSize(fromW, fromH); texture.setOnFrameAvailableListener({ came.release() }, Handler(thread.looper)); surface = Surface(texture)
            val corners = ByteBuffer.allocateDirect(32).order(ByteOrder.nativeOrder()).asFloatBuffer().put(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f)); corners.position(0)
            GLES20.glGetAttribLocation(program, "corner").let { GLES20.glEnableVertexAttribArray(it); GLES20.glVertexAttribPointer(it, 2, GLES20.GL_FLOAT, false, 0, corners) }
            // Each new point is the middle of four, or a much larger picture would flicker once it is small.
            GLES20.glUniform2f(GLES20.glGetUniformLocation(program, "step"), 0.25f / w, 0.25f / h); GLES20.glViewport(0, 0, w, h)
        }

        fun draw(time: Long) {
            if (!came.tryAcquire(3, TimeUnit.SECONDS)) throw Failed("no picture")
            texture.updateTexImage(); texture.getTransformMatrix(turn); if (turn.all { abs(it) < 1e-6f }) Matrix.setIdentityM(turn, 0)
            GLES20.glUniformMatrix4fv(GLES20.glGetUniformLocation(program, "turn"), 1, false, turn, 0); GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
            EGLExt.eglPresentationTimeANDROID(display, window, time * 1_000); if (!EGL14.eglSwapBuffers(display, window)) throw Failed("nothing takes it")
        }

        fun release() {
            surface.release(); texture.release(); EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT); EGL14.eglDestroySurface(display, window); EGL14.eglDestroyContext(display, context); EGL14.eglReleaseThread(); into.release(); thread.quitSafely()
        }

        private companion object {
            const val PLACE = "attribute vec4 corner; varying vec2 at; void main() { gl_Position = corner; at = corner.xy * 0.5 + 0.5; }"
            const val COLOR = "#extension GL_OES_EGL_image_external : require\nprecision highp float; varying vec2 at; uniform mat4 turn; uniform vec2 step; uniform samplerExternalOES picture; vec4 one(float x, float y) { return texture2D(picture, (turn * vec4(at + step * vec2(x, y), 0.0, 1.0)).xy); } void main() { gl_FragColor = (one(-1.0, -1.0) + one(1.0, -1.0) + one(-1.0, 1.0) + one(1.0, 1.0)) * 0.25; }"
        }
    }

    companion object {
        /** What the phone's own camera took: people watch it on a phone. */
        val Camera = Small(1_280, 3_000_000); val Other = Small(1_920, 5_000_000)
        private const val LONGEST = 10 * 60_000L; private const val STUCK = 10_000L; private const val ROOM = 4 * 1024 * 1024
    }
}
