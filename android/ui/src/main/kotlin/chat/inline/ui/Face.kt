package chat.inline.ui

import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.Typeface
import java.text.BreakIterator
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.drawIntoCanvas
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.unit.Dp
import kotlin.math.abs
import kotlin.math.roundToInt

/** What stands for a person, a thread or a space where there is no photo. [seed] picks the color and is the name for people, so that everyone has the same one on all their devices. */
@Immutable data class Face(val kind: Kind, val seed: String, val sign: String, /** Goes over it once it is here. */ val photo: Any? = null) {
    enum class Kind { Person, Thread, Space }

    companion object {
        fun person(first: String?, last: String?, username: String?, email: String? = null, photo: Any? = null): Face {
            fun String?.word() = this?.trim()?.ifEmpty { null }
            val local = email.word()?.substringBefore('@')?.ifEmpty { null }
            val seed = if (first.word() != null || last.word() != null || local != null) listOfNotNull(first.word() ?: local ?: "User", last.word()).joinToString(" ") else username.word()?.trim('@')?.ifEmpty { null } ?: "User"
            return Face(Kind.Person, seed, seed.firstSign(), photo)
        }
        fun thread(emoji: String?, title: String) = Face(Kind.Thread, title, emoji?.ifBlank { null } ?: "")
        fun space(name: String, photo: Any? = null) = Face(Kind.Space, name, name.trim().firstSign(), photo)

        /** The palette of the iPhone, Mac and web apps, in their order. */
        internal val palette = intArrayOf(
            0xFFDB2678.toInt(), 0xFFFF9400.toInt(), 0xFF8A52EB.toInt(), 0xFFDBA305.toInt(), 0xFF00A194.toInt(), 0xFF057AFF.toInt(),
            0xFF00B8A6.toInt(), 0xFF33AD4C.toInt(), 0xFFEB3833.toInt(), 0xFF5957D6.toInt(), 0xFF1FB87A.toInt(), 0xFF00ADDB.toInt(),
        )
        fun color(seed: String): Int = palette[seed.toByteArray().fold(0) { sum, byte -> (sum + (byte.toInt() and 0xFF)) % palette.size }]
    }
}

/** An emoji can be several characters long. */
internal fun String.firstSign(): String { val whole = BreakIterator.getCharacterInstance().also { it.setText(this) }; val end = whole.next(); return if (end <= 0) "" else substring(0, end).uppercase() }

/** Draws faces, for Compose and for the message list, which has none. For one thread. */
class FacePaint(private val dark: Boolean) {
    private val fill = Paint(Paint.ANTI_ALIAS_FLAG); private val letter = Paint(Paint.ANTI_ALIAS_FLAG).apply { textAlign = Paint.Align.CENTER }
    private val picture = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG); private val edge = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val place = Matrix(); private val shades = HashMap<Pair<Int, Int>, LinearGradient>()

    fun draw(canvas: Canvas, face: Face, photo: Bitmap?, left: Float, top: Float, size: Float) {
        val round = if (face.kind == Face.Kind.Space) size * 0.28f else size / 2
        if (photo != null) {
            val shader = BitmapShader(photo, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP); val by = size / minOf(photo.width, photo.height)
            place.setScale(by, by); place.postTranslate(left + (size - photo.width * by) / 2, top + (size - photo.height * by) / 2); shader.setLocalMatrix(place)
            picture.shader = shader; canvas.drawRoundRect(left, top, left + size, top + size, round, round, picture)
            return
        }
        val saved = canvas.save(); canvas.translate(left, top)
        val plain = face.kind == Face.Kind.Thread
        if (plain) { fill.shader = null; fill.color = if (dark) 0xFF2A2C30.toInt() else 0xFFF0F0F2.toInt() }
        else {
            val base = Face.color(face.seed)
            fill.shader = shades.getOrPut(base to size.toInt()) { LinearGradient(0f, 0f, 0f, size, brighter(base, 0.2f), base, Shader.TileMode.CLAMP) }; fill.color = -1
        }
        canvas.drawRoundRect(0f, 0f, size, size, round, round, fill)
        if (!plain) { edge.strokeWidth = size / 80; edge.color = 0x14000000; canvas.drawRoundRect(0f, 0f, size, size, round, round, edge) }
        if (face.sign.isNotEmpty()) {
            letter.textSize = size * if (plain) 0.52f else 0.46f; letter.typeface = if (plain) Typeface.DEFAULT else Typeface.create("sans-serif-medium", Typeface.NORMAL); letter.color = if (plain && !dark) 0xFF000000.toInt() else -1
            canvas.drawText(face.sign, size / 2, size / 2 - (letter.ascent() + letter.descent()) / 2, letter)
        } else if (plain) bubble(canvas, size)
        canvas.restoreToCount(saved)
    }

    /** For a thread without an emoji: a bubble with two lines in it. */
    private fun bubble(canvas: Canvas, size: Float) {
        edge.color = if (dark) 0x99EBEBF5.toInt() else 0x993C3C43.toInt(); edge.strokeWidth = size * 0.045f; edge.strokeCap = Paint.Cap.ROUND
        val a = size * 0.29f; val b = size * 0.71f; val round = size * 0.13f
        canvas.drawRoundRect(a, size * 0.31f, b, size * 0.66f, round, round, edge)
        canvas.drawLine(size * 0.4f, size * 0.44f, size * 0.6f, size * 0.44f, edge); canvas.drawLine(size * 0.4f, size * 0.54f, size * 0.52f, size * 0.54f, edge)
    }
    /** The same hue, as full as before. */
    private fun brighter(color: Int, by: Float): Int {
        val parts = floatArrayOf((color shr 16 and 0xFF) / 255f, (color shr 8 and 0xFF) / 255f, (color and 0xFF) / 255f); val low = parts.min(); val wide = parts.max() - low
        val light = low + wide / 2; val new = (light + by).coerceAtMost(1f); val full = if (wide == 0f) 0f else wide / (1 - abs(2 * light - 1)) * (1 - abs(2 * new - 1))
        return parts.fold(0xFF) { all, part -> all shl 8 or ((new - full / 2 + (if (wide == 0f) 0f else (part - low) / wide) * full) * 255).roundToInt().coerceIn(0, 255) }
    }
}

@Composable
fun Avatar(face: Face, size: Dp, modifier: Modifier = Modifier) {
    val dark = Inline.colors.dark; val paint = remember(dark) { FacePaint(dark) }; val photo = rememberPicture(face.photo, size)
    Canvas(modifier.size(size)) { drawIntoCanvas { paint.draw(it.nativeCanvas, face, photo, 0f, 0f, this.size.width) } }
}
