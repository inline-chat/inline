package chat.inline.android

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.changedToUpIgnoreConsumed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.Notices
import chat.inline.ui.Text
import chat.inline.ui.Type
import chat.inline.ui.floating
import chat.inline.ui.tap
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** What the field for writing needs for voice messages. [keep] writes down the one that waits to be sent, since the app can be ended before it is. */
internal class Speech(val recorder: Recorder, val sound: Sound, val notices: Notices, val keep: (Spoken?) -> Unit)

/**
 * Recording, as people know it from other apps: hold the button and speak, let go and it is sent. Sliding away from it takes it
 * back, sliding up lets go of the button, and so does a short tap, which is also how it works without holding anything.
 */
@Stable internal class Talking(private val writing: Writing, private val speech: Speech, private val scope: CoroutineScope, private val words: Words, private val view: View, private val send: (Spoken, Boolean) -> Unit) {
    val live: Recorder.Live? get() = speech.recorder.live?.takeIf { it.into === writing }
    /** The finger is on it. */
    private var holding by mutableStateOf(false)
    /** Not any more once it ended by itself, such as when someone called. */
    val held get() = holding && live != null
    /** How far it went from where it began: towards the start of the line, and up. In pixels. */
    var aside by mutableFloatStateOf(0f); private set
    var up by mutableFloatStateOf(0f); private set

    fun begin(hold: Boolean): Boolean {
        if (speech.recorder.taken) { say(R.string.not_in_a_call); return false }
        val live = speech.recorder.start(writing, { done -> writing.spoken = done; speech.keep(done) }) { holding = false; say(R.string.cant_record) } ?: return false
        feel(HapticFeedbackConstants.KEYBOARD_TAP); holding = hold; live.free = !hold; aside = 0f; up = 0f; return true
    }
    fun slide(aside: Float, up: Float) { this.aside = aside; this.up = up }
    /** It goes on without the finger. */
    fun free() { if (!held) return; holding = false; live?.free = true; feel(if (Build.VERSION.SDK_INT >= 34) HapticFeedbackConstants.GESTURE_THRESHOLD_ACTIVATE else HapticFeedbackConstants.CLOCK_TICK) }
    fun drop() { holding = false; speech.recorder.drop(); feel(HapticFeedbackConstants.REJECT) }
    /** To hear it before it is sent. */
    fun review() { holding = false; speech.recorder.keep(); feel(HapticFeedbackConstants.KEYBOARD_TAP) }
    fun finish(silent: Boolean = false) { val short = held; holding = false; feel(HapticFeedbackConstants.CONFIRM); scope.launch { speech.recorder.end()?.let { send(it, silent) } ?: if (short) say(R.string.hold_to_record) else Unit } }

    /** What was recorded and isn't sent. */
    fun sendKept(silent: Boolean = false) { val it = writing.spoken ?: return; speech.sound.stop(); writing.spoken = null; send(it, silent) }
    fun dropKept() { val it = writing.spoken ?: return; speech.sound.stop(); writing.spoken = null; speech.keep(null); it.file.delete() }

    private fun say(what: Int) { scope.launch { speech.notices.show(words[what]) } }
    private fun feel(what: Int) { view.performHapticFeedback(what) }
}

@Composable
internal fun rememberTalking(writing: Writing, speech: Speech, scope: CoroutineScope, send: (Spoken, Boolean) -> Unit): Talking {
    val words = LocalWords.current; val view = LocalView.current; val now by rememberUpdatedState(send); val talking = remember(writing, speech, words, view) { Talking(writing, speech, scope, words, view) { one, silent -> now(one, silent) } }
    // The phone gives no sound to an app that nobody sees. What is there so far waits here.
    LifecycleStartEffect(talking) { onStopOrDispose { if (talking.live != null) speech.recorder.keep() } }
    val on = talking.live != null; DisposableEffect(on, view) { if (on) view.keepScreenOn = true; onDispose { if (on) view.keepScreenOn = false } }
    BackHandler(on) { talking.review() }
    return talking
}

/** The button. It has to stay the same one from the first touch to the last, whatever is beside it. */
@Composable
internal fun Mic(talking: Talking, speech: Speech, scope: CoroutineScope, words: Words) {
    val colors = Inline.colors; val context = LocalContext.current; val wide = LocalWindowInfo.current.containerSize.width; val side = if (LocalLayoutDirection.current == LayoutDirection.Rtl) 1f else -1f
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { yes ->
        // Android asks twice at most, and after that only its settings help.
        if (!yes) scope.launch { if (speech.notices.show(words[R.string.no_microphone], words[R.string.settings])) try { context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))) } catch (_: ActivityNotFoundException) {} }
    }
    fun begin(hold: Boolean): Boolean { if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return talking.begin(hold); launcher.launch(Manifest.permission.RECORD_AUDIO); return false }
    val held = talking.held; val size by animateFloatAsState(if (held) 1f else 0f, spring(0.7f, 700f)); val loud by animateFloatAsState(if (held) (talking.live?.loud?.lastOrNull()?.toInt()?.and(0xFF) ?: 0) / 255f else 0f, spring(1f, 500f))
    // It takes the place of the arrow that sends. A second tap there, in a hurry, was meant for that one.
    val since = remember { SystemClock.uptimeMillis() }
    // It goes with the finger, and back to its place without it.
    val aside by animateFloatAsState(if (held) talking.aside else 0f, if (held) snap() else spring(1f, 700f)); val up by animateFloatAsState(if (held) talking.up else 0f, if (held) snap() else spring(1f, 700f))
    Box(Modifier.size(42.dp).semantics { role = Role.Button; contentDescription = words[R.string.record_voice]; onClick { begin(hold = false) } }.pointerInput(talking, side, wide) {
        val far = min(wide * 0.35f, 140.dp.toPx()); val high = 57.dp.toPx()
        awaitEachGesture {
            val down = awaitFirstDown(); down.consume()
            if (down.uptimeMillis - since < HASTY || !begin(hold = true)) return@awaitEachGesture
            while (true) {
                val change = awaitPointerEvent().changes.find { it.id == down.id } ?: break
                // It ended on this phone's side already, such as when someone called. The finger can stay as long as it likes.
                if (!talking.held) { change.consume(); if (change.changedToUpIgnoreConsumed()) break; continue }
                val by = change.position - down.position; val aside = max(0f, by.x * side); val up = max(0f, -by.y)
                if (change.changedToUpIgnoreConsumed()) {
                    // Android took the touch away, for a gesture of its own: nothing is lost by going on.
                    if (change.isConsumed || change.uptimeMillis - down.uptimeMillis < TAP) talking.free() else if (aside > far * 0.55f && aside > up) talking.drop() else talking.finish()
                    change.consume(); break
                }
                change.consume()
                // Along one of them only, so that nobody does both a little.
                talking.slide(if (aside >= up) aside else 0f, if (up > aside) up else 0f)
                if (aside >= up && aside > far) talking.drop() else if (up > aside && up > high) talking.free()
            }
        }
    }, Alignment.Center) {
        if (size > 0.01f) {
            // Where the finger can go to.
            Box(Modifier.offset(y = (-74).dp).requiredSize(38.dp, 52.dp).graphicsLayer { alpha = size; translationY = -up * 0.3f }.floating(CircleShape), Alignment.Center) { Icon(Icons.Lock, null, size = 20.dp, color = colors.quiet) }
            Box(Modifier.requiredSize(42.dp).graphicsLayer { val by = 1f + size * (0.75f + loud * 0.45f); scaleX = by; scaleY = by; alpha = 0.25f * size; translationX = side * aside; translationY = -up }.background(colors.accent, CircleShape))
        }
        Box(Modifier.requiredSize(42.dp).graphicsLayer { val by = 0.76f + size * 0.79f; scaleX = by; scaleY = by; translationX = side * aside; translationY = -up }.background(colors.accent.copy(alpha = size), CircleShape))
        Icon(Icons.Mic, null, Modifier.graphicsLayer { translationX = side * aside; translationY = -up }, 22.dp, if (size > 0.5f) Color.White else colors.quiet)
    }
}

/** What stands in the place of the words while someone speaks. */
@Composable
internal fun RowScope.SpeakingBar(live: Recorder.Live, talking: Talking, words: Words) {
    val colors = Inline.colors; val seconds by remember(live) { derivedStateOf { (live.millis / 1000).toInt() } }
    if (live.free) {
        Round(Icons.Trash, words[R.string.discard], colors.quiet) { talking.drop() }
        Bars(Modifier.weight(1f).padding(horizontal = 6.dp), colors.danger, colors.danger) { count -> val step = 3; val all = live.loud.size / step; FloatArray(count) { i -> val at = all - count + i; if (at < 0) 0f else (0 until step).maxOf { live.loud[at * step + it].toInt() and 0xFF } / 255f } to count }
        Text(words.length(seconds), Modifier.align(Alignment.CenterVertically).padding(horizontal = 4.dp), Type.small, colors.quiet, 1)
        Round(Icons.Stop, words[R.string.stop_recording], colors.danger) { talking.review() }
    } else {
        val dot by remember(live) { derivedStateOf { live.millis / 500 % 2 == 0L } }
        Box(Modifier.align(Alignment.CenterVertically).padding(start = 17.dp, end = 9.dp).size(9.dp).alpha(if (dot) 1f else 0.25f).background(colors.danger, CircleShape))
        Text(words.length(seconds), Modifier.align(Alignment.CenterVertically), Type.body, lines = 1)
        val side = if (LocalLayoutDirection.current == LayoutDirection.Rtl) 1f else -1f
        Row(Modifier.weight(1f).height(42.dp).graphicsLayer { translationX = side * talking.aside * 0.6f; alpha = (1f - talking.aside / 140.dp.toPx()).coerceIn(0f, 1f) }, Arrangement.spacedBy(4.dp, Alignment.CenterHorizontally), Alignment.CenterVertically) { Icon(Icons.Back, null, size = 15.dp, color = colors.quiet); Text(words[R.string.slide_to_cancel], style = Type.small, color = colors.quiet, lines = 1) }
    }
}

/** One that was recorded: it can be heard, thrown away or sent. */
@Composable
internal fun RowScope.SpokenBar(spoken: Spoken, talking: Talking, sound: Sound, words: Words) {
    val colors = Inline.colors; val id = "spoken-${spoken.file.name}"; val playing by sound.now.collectAsStateWithLifecycle(); val mine = playing?.takeIf { it.id == id }
    fun play() { if (!sound.turn(id)) sound.play(id, spoken.file) }
    fun seek(to: Float) { if (mine == null) sound.play(id, spoken.file); sound.seek(id, to.coerceIn(0f, 1f)) }
    Round(Icons.Trash, words[R.string.discard], colors.quiet) { talking.dropKept() }
    Round(if (mine?.on == true) Icons.Pause else Icons.Play, words[if (mine?.on == true) R.string.pause else R.string.play], colors.accent) { play() }
    val turned = LocalLayoutDirection.current == LayoutDirection.Rtl; val at by rememberUpdatedState<(Float) -> Unit> { seek(if (turned) 1 - it else it) }
    Bars(Modifier.weight(1f).padding(horizontal = 6.dp).pointerInput(id) { detectTapGestures { at(it.x / size.width) } }.pointerInput(id) { detectHorizontalDragGestures { change, _ -> change.consume(); at(change.position.x / size.width) } }, colors.accent, colors.quiet.copy(alpha = 0.4f)) { count ->
        val few = Recorder.few(spoken.loud, count); FloatArray(count) { (few[it].toInt() and 0xFF) / 255f } to ((mine?.at ?: 1f) * count).toInt()
    }
    Text(mine?.time ?: words.length(((spoken.millis + 999) / 1000).toInt()), Modifier.align(Alignment.CenterVertically).padding(horizontal = 4.dp), Type.small, colors.quiet, 1)
}

@Composable
private fun Round(icon: Icons, label: String, color: Color, onTap: () -> Unit) = Box(Modifier.size(42.dp).tap(CircleShape, onTap = onTap).semantics { contentDescription = label }, Alignment.Center) { Icon(icon, null, size = 21.dp, color = color) }

/** [bars]: how loud each of so many is, and how many of them are over. */
@Composable
private fun Bars(modifier: Modifier, over: Color, left: Color, bars: (Int) -> Pair<FloatArray, Int>) = Canvas(modifier.height(42.dp)) {
    val wide = 2.5.dp.toPx(); val step = 4.5.dp.toPx(); val count = max(1, ((size.width + step - wide) / step).toInt()); val (all, until) = bars(count); val turned = layoutDirection == LayoutDirection.Rtl
    for (i in 0 until count) { val high = max(wide, 26.dp.toPx() * abs(all[i])); val x = if (turned) size.width - i * step - wide else i * step; drawRoundRect(if (i < until) over else left, Offset(x, (size.height - high) / 2), Size(wide, high), CornerRadius(wide / 2)) }
}

/** Milliseconds. Shorter than this is a tap. */
private const val TAP = 250L; private const val HASTY = 450L
