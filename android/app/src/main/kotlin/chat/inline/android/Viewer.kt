package chat.inline.android

import android.graphics.Bitmap
import android.graphics.SurfaceTexture
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.view.Surface
import android.view.TextureView
import android.view.WindowInsetsController
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.progressSemantics
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.geometry.lerp
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.util.lerp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.timeline.Picture
import chat.inline.ui.Icons
import chat.inline.ui.LocalPictures
import chat.inline.ui.RoundButton
import chat.inline.ui.Spinner
import chat.inline.ui.Text
import chat.inline.ui.Type
import chat.inline.ui.rest
import java.io.File
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/** Photos and videos over the whole screen. Two fingers make one larger, a swipe goes to the next one, and pulling it away closes it. */
@Composable
internal fun Viewer(core: Core, deeds: Deeds, all: List<Picture>, first: Int, onClose: () -> Unit) {
    val words = LocalWords.current; val pictures = LocalPictures.current; val scope = rememberCoroutineScope(); val shown = remember { Animatable(0f) }; var closing by remember { mutableStateOf(false) }
    var at by remember { mutableIntStateOf(first) }; val picture = all[at]
    LaunchedEffect(closing) { if (!closing) shown.animateTo(1f, spring(1f, 700f)) else { shown.animateTo(0f, spring(1f, 900f)); onClose() } }
    BackHandler { closing = true }; WithoutKeyboard()
    // The clock is on black now, whatever it is on otherwise.
    val window = LocalActivity.current?.window
    DisposableEffect(window) { val bars = window?.insetsController; val before = bars?.systemBarsAppearance; bars?.setSystemBarsAppearance(0, DARK_CLOCK); onDispose { if (before != null) bars.setSystemBarsAppearance(before, DARK_CLOCK) } }
    // Those beside it too, so that they are there when someone swipes. False: it can't be had now. They are this large only here, and would push the chat's own out of memory.
    val large = remember { mutableStateMapOf<Picture, Any>() }
    LaunchedEffect(at) {
        val three = listOfNotNull(all[at], all.getOrNull(at + 1), all.getOrNull(at - 1)); (large.keys.toSet() - three.toSet()).forEach { large -= it }
        // One that can't be had now is asked for again, and each time later.
        for (one in three) if (large[one] !is Bitmap && pictures != null) launch { var wait = 5_000L; while (true) { val got = pictures.get(one.source, LARGE, keep = false); large[one] = got ?: false; if (got != null) break; pictures.rest(wait); wait = min(wait * 3, 120_000) } }
    }
    fun bitmap(one: Picture) = large[one] as? Bitmap
    var size by remember { mutableStateOf(Size.Zero) }; val zoom = remember { Animatable(1f) }; var moved by remember { mutableStateOf(Offset.Zero) }; var pull by remember { mutableFloatStateOf(0f) }; val slide = remember { Animatable(0f) }; var bare by remember { mutableStateOf(false) }
    val video = if (picture.video) remember(at) { Film(core, deeds.thing(picture.key)?.let { thing -> suspend { deeds.file(thing) } }) } else null
    /** Its edges don't come further in than those of the screen. */
    fun hold(to: Offset, by: Float): Offset { val picture = all[at]; val fit = min(size.width / picture.width, size.height / picture.height); val x = max(0f, (picture.width * fit * by - size.width) / 2); val y = max(0f, (picture.height * fit * by - size.height) / 2); return Offset(to.x.coerceIn(-x, x), to.y.coerceIn(-y, y)) }
    LaunchedEffect(size) { moved = hold(moved, zoom.value) }
    // For as long as the page is there, so that the next swipe can begin while the last one still moves.
    Box(Modifier.fillMaxSize().graphicsLayer { alpha = shown.value }.pointerInput(Unit) {
        detectTapGestures(onDoubleTap = { on -> if (!all[at].video) scope.launch { val from = zoom.value; val to = if (from > 1.05f) 1f else 2.5f; val start = moved; val end = if (to == 1f) Offset.Zero else hold((Offset(size.width / 2, size.height / 2) - on) * (to - 1), to); zoom.animateTo(to, spring(1f, 500f)) { moved = lerp(start, end, (value - from) / (to - from)) } } }) { bare = !bare }
    }.pointerInput(Unit) {
        awaitEachGesture {
            // What is under the finger can want it for itself, such as the position of a video.
            if (awaitFirstDown(false).isConsumed) return@awaitEachGesture
            var sideways = 0f; var way: Boolean? = null; var from = 0f; var far = Offset.Zero; var moves = false
            while (true) {
                val event = awaitPointerEvent(); if (event.changes.none { it.pressed }) break
                val by = event.calculateZoom(); val pan = event.calculatePan()
                if (event.changes.size == 1 && zoom.value <= 1.01f) {
                    // Which way it goes is settled once, when the finger has moved a little.
                    sideways += pan.x; pull += pan.y; if (way == null && max(abs(pull), abs(sideways)) > viewConfiguration.touchSlop) { way = abs(sideways) > abs(pull) && all.size > 1; /* The last one can still move until here. */ from = slide.value - sideways }
                    if (way == true) { val end = sideways > 0 && at == 0 || sideways < 0 && at == all.size - 1; pull = 0f; val to = from + if (end) sideways / 4 else sideways; scope.launch { slide.snapTo(to) } }
                    if (way != null) event.changes.forEach { if (it.positionChanged()) it.consume() }
                } else if (!all[at].video && (by != 1f || pan != Offset.Zero)) {
                    // One finger that hardly moves is a tap.
                    far += pan; if (event.changes.size > 1 || far.getDistance() > viewConfiguration.touchSlop) moves = true; if (!moves) continue
                    val new = (zoom.value * by).coerceIn(1f, 6f); val middle = event.calculateCentroid(false) - Offset(size.width / 2, size.height / 2)
                    moved = hold((moved - middle) * (new / zoom.value) + middle + pan, new); scope.launch { zoom.snapTo(new) }; event.changes.forEach { if (it.positionChanged()) it.consume() }
                }
            }
            if (way == true) {
                val next = if (abs(sideways) < 56.dp.toPx()) 0 else if (sideways < 0) 1 else -1; val there = at + next in all.indices
                // The next one is the one that is looked at from now on, and comes from where it is.
                scope.launch { if (next != 0 && there) { at += next; moved = Offset.Zero; zoom.snapTo(1f); slide.snapTo(slide.value + next * (size.width + GAP.toPx())) }; slide.animateTo(0f, spring(1f, 700f)) }
            } else if (abs(pull) > 90.dp.toPx()) closing = true else if (pull != 0f) scope.launch { Animatable(pull).animateTo(0f, spring(1f, 700f)) { pull = value } }
        }
    }) {
        Canvas(Modifier.fillMaxSize()) { size = this.size; drawRect(Color.Black, alpha = (1 - abs(pull) / this.size.height * 1.6f).coerceIn(0f, 1f)) }
        fun DrawScope.one(picture: Picture, bitmap: Bitmap?, x: Float, by: Float, to: Offset) {
            // What is known of its shape comes from whoever sent it. The picture knows better.
            val image = bitmap ?: pictures?.here(picture.source, 1) ?: pictures?.tiny(picture.source) ?: return; val w = if (bitmap != null) bitmap.width.toFloat() else picture.width.toFloat(); val h = if (bitmap != null) bitmap.height.toFloat() else picture.height.toFloat()
            val fit = min(this.size.width / w, this.size.height / h) * by * lerp(0.92f, 1f, shown.value) * (1 - abs(pull) / this.size.height * 0.3f)
            drawImage(image.asImageBitmap(), dstOffset = IntOffset(((this.size.width - w * fit) / 2 + to.x + x).roundToInt(), ((this.size.height - h * fit) / 2 + to.y).roundToInt()), dstSize = IntSize((w * fit).roundToInt(), (h * fit).roundToInt()))
        }
        Canvas(Modifier.fillMaxSize().semantics { contentDescription = picture.title }) {
            val by = slide.value; val step = this.size.width + GAP.toPx()
            if (by > 0) all.getOrNull(at - 1)?.let { one(it, bitmap(it), by - step, 1f, Offset.Zero) }
            if (by < 0) all.getOrNull(at + 1)?.let { one(it, bitmap(it), by + step, 1f, Offset.Zero) }
            if (video?.started != true) one(picture, bitmap(picture), by, zoom.value, moved + Offset(0f, pull))
        }
        if (video != null) FilmView(video, Modifier.fillMaxSize().absoluteOffset { IntOffset(slide.value.roundToInt(), pull.roundToInt()) })
        else if (large[picture] == null) Spinner(Modifier.align(Alignment.Center), 26.dp, Color.White)
        else if (large[picture] == false && pictures?.here(picture.source, 1) == null) Text(words[R.string.cant_get], Modifier.align(Alignment.Center).padding(40.dp), color = Color.White)
        val above by animateFloatAsState(if (bare) 0f else 1f, spring(1f, 900f), label = "buttons")
        if (above > 0f) Box(Modifier.fillMaxSize().graphicsLayer { alpha = above }.safeDrawingPadding().padding(12.dp)) {
            RoundButton(Icons.Close, words[R.string.close]) { closing = true }
            Row(Modifier.align(Alignment.TopEnd), Arrangement.spacedBy(8.dp)) { RoundButton(Icons.Save, words[R.string.save_to_phone]) { deeds.save(picture) }; RoundButton(Icons.Share, words[R.string.share]) { deeds.share(picture) } }
            if (video != null) FilmControls(core, deeds, picture, video, Modifier.align(Alignment.BottomCenter))
        }
    }
}

/** One video. It begins by itself as soon as it is here. */
@Stable private class Film(val core: Core, val get: (suspend () -> File?)?) {
    var file by mutableStateOf<File?>(null); var trouble by mutableStateOf(false)
    /** The first picture of it has been drawn. */
    var started by mutableStateOf(false); var on by mutableStateOf(false); var at by mutableFloatStateOf(0f); var seconds by mutableIntStateOf(0); var shape by mutableStateOf<Size?>(null)
    var player: MediaPlayer? = null
    fun turn() { val player = player ?: return; if (on) player.pause() else { if (at >= 0.999f) player.seekTo(0); player.start() }; on = !on }
    fun seek(to: Float) { val player = player ?: return; at = to; player.seekTo((player.duration * to).toLong(), MediaPlayer.SEEK_CLOSEST) }
}

@Composable
private fun FilmView(film: Film, modifier: Modifier) {
    val view = LocalView.current; val audio = LocalContext.current.getSystemService(AudioManager::class.java)
    LaunchedEffect(film) {
        film.core.sound.stop()
        // Again when there is a connection.
        while (film.file == null) { val before = film.core.photos.back.value; film.file = film.get?.invoke(); film.trouble = film.file == null; if (film.file != null || film.get == null) break; film.core.photos.back.first { it != before }; film.trouble = false }
    }
    val file = film.file ?: return
    LaunchedEffect(film, film.on) { view.keepScreenOn = film.on; try { while (film.on) { delay(50); film.player?.let { film.at = it.currentPosition.toFloat() / it.duration.coerceAtLeast(1) } } } finally { view.keepScreenOn = false } }
    // Nobody wants to hear one that isn't seen.
    LifecycleStartEffect(film) { onStopOrDispose { if (film.on) film.turn() } }
    DisposableEffect(film) {
        val alone = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT).setAudioAttributes(SOUND).setOnAudioFocusChangeListener { if (it < 0 && film.on) film.turn() }.build(); audio.requestAudioFocus(alone)
        onDispose { audio.abandonAudioFocusRequest(alone); film.player?.release(); film.player = null; film.on = false }
    }
    Box(modifier, Alignment.Center) {
        AndroidView({ context ->
            TextureView(context).apply {
                isOpaque = false
                surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, wide: Int, high: Int) {
                        val before = film.player; if (before != null) { before.setSurface(Surface(texture)); return }
                        val new = MediaPlayer(); film.player = new
                        try {
                            new.setAudioAttributes(SOUND); new.setDataSource(file.path); new.setSurface(Surface(texture))
                            new.setOnVideoSizeChangedListener { _, w, h -> if (w > 0 && h > 0) { film.shape = Size(w.toFloat(), h.toFloat()); fit(w, h) } }
                            new.setOnPreparedListener { film.seconds = it.duration / 1000; it.start(); film.on = true }
                            new.setOnCompletionListener { film.on = false; film.at = 1f }; new.setOnErrorListener { _, _, _ -> film.on = false; film.trouble = true; true }; new.prepareAsync()
                        } catch (_: Exception) { film.trouble = true }
                    }
                    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, wide: Int, high: Int) { film.shape?.let { fit(it.width.toInt(), it.height.toInt()) } }
                    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean { film.player?.setSurface(null); return true }
                    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) { film.started = true }
                }
            }
        }, Modifier.fillMaxSize())
    }
}

/** The view fills the screen, and the video keeps its shape in it. */
private fun TextureView.fit(w: Int, h: Int) { if (width == 0 || height == 0) return; val by = min(width.toFloat() / w, height.toFloat() / h); setTransform(android.graphics.Matrix().apply { setScale(w * by / width, h * by / height, width / 2f, height / 2f) }) }

@Composable
private fun FilmControls(core: Core, deeds: Deeds, picture: Picture, film: Film, modifier: Modifier) {
    val words = LocalWords.current; val going by core.files.going.collectAsStateWithLifecycle(); val id = remember(picture) { deeds.thing(picture.key)?.id }
    Row(modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
        if (film.trouble) Text(words[if (film.file == null) R.string.cant_get else R.string.cant_open], Modifier.weight(1f), color = Color.White)
        else if (film.file == null) {
            val part = going[id] ?: 0f
            Canvas(Modifier.size(28.dp).progressSemantics(part)) { val wide = 2.6.dp.toPx(); val inner = Size(this.size.width - wide, this.size.height - wide); drawArc(Color.White.copy(alpha = 0.3f), 0f, 360f, false, Offset(wide / 2, wide / 2), inner, style = Stroke(wide)); drawArc(Color.White, -90f, 360 * max(0.03f, part), false, Offset(wide / 2, wide / 2), inner, style = Stroke(wide, cap = StrokeCap.Round)) }
        } else {
            RoundButton(if (film.on) Icons.Pause else Icons.Play, words[if (film.on) R.string.pause else R.string.play]) { film.turn() }
            Text(words.length((film.seconds * film.at).roundToInt()), style = Type.small, color = Color.White)
            Canvas(Modifier.weight(1f).height(44.dp).progressSemantics(film.at).semantics { contentDescription = words[R.string.position] }.pointerInput(film) {
                awaitEachGesture { val down = awaitFirstDown(); down.consume(); film.seek((down.position.x / size.width).coerceIn(0f, 1f)); while (true) { val event = awaitPointerEvent(); val one = event.changes.first(); if (!one.pressed) break; if (one.positionChanged()) film.seek((one.position.x / size.width).coerceIn(0f, 1f)); one.consume() } }
            }) {
                val y = this.size.height / 2; val wide = 4.dp.toPx(); val x = this.size.width * film.at
                drawLine(Color.White.copy(alpha = 0.35f), Offset(0f, y), Offset(this.size.width, y), wide, StrokeCap.Round); drawLine(Color.White, Offset(0f, y), Offset(x, y), wide, StrokeCap.Round); drawCircle(Color.White, 7.dp.toPx(), Offset(x, y))
            }
            Text(words.length(film.seconds), style = Type.small, color = Color.White)
        }
    }
}

private val SOUND = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build()
private val GAP = 18.dp
private const val LARGE = 1_400
private const val DARK_CLOCK = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
