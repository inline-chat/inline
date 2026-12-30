package chat.inline.ui

import android.graphics.Bitmap
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import kotlinx.coroutines.delay

/** Gets the pictures that [Face.photo] and photos in messages name. The app has one that asks the server and keeps them. */
interface Pictures {
    /** A few dots of color to show until it is here. */
    fun tiny(photo: Any): Bitmap?

    /** At once, if it is in memory. */
    fun here(photo: Any, pixels: Int): Bitmap?

    /** With at least so many pixels on its shorter side, if there is one that large. Null when it can't be had now. */
    suspend fun get(photo: Any, pixels: Int): Bitmap?
}

val LocalPictures = staticCompositionLocalOf<Pictures?> { null }

@Composable
fun rememberPicture(photo: Any?, size: Dp): Bitmap? {
    val pictures = LocalPictures.current; val pixels = with(LocalDensity.current) { size.roundToPx() }
    val picture by produceState(photo?.let { pictures?.here(it, pixels) }, photo, pictures, pixels) {
        if (photo == null || pictures == null) { value = null; return@produceState }
        // One that can't be had now is asked for again, and each time later.
        value = pictures.here(photo, pixels); var wait = 5_000L; while (value == null) { value = pictures.get(photo, pixels) ?: run { delay(wait); wait = minOf(wait * 3, 120_000); null } }
    }
    return picture ?: photo?.let { pictures?.tiny(it) }
}
