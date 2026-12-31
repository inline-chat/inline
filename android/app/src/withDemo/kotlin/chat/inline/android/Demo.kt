package chat.inline.android

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import android.graphics.pdf.PdfDocument
import androidx.compose.runtime.Composable
import chat.inline.fixtures.MADE_UP_PICTURES
import chat.inline.fixtures.madeUpAccount
import chat.inline.fixtures.madeUpServer
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import java.io.ByteArrayOutputStream
import kotlin.math.sin

/** Opens an account with made-up chats, from a server inside the app. */
val demo: (suspend (Core) -> Unit)? get() = { core -> core.openDemo { madeUpAccount().also { it.size = ::sizeOf } } }
private fun sizeOf(bytes: ByteArray): Pair<Int, Int> = BitmapFactory.Options().apply { inJustDecodeBounds = true; BitmapFactory.decodeByteArray(bytes, 0, bytes.size, this) }.let { maxOf(1, it.outWidth) to maxOf(1, it.outHeight) }
/** A page with every part of the interface, to look at them all together. */
val parts: (@Composable (() -> Unit) -> Unit)? get() = { onBack -> PartsScreen(onBack) }

/** Draws the made-up account's pictures instead of getting them: hills in the evening, of another color each. */
val madeUpPictures: Interceptor? get() = Interceptor { chain ->
    val url = chain.request().url; if (url.host != MADE_UP_PICTURES) return@Interceptor chain.proceed(chain.request())
    val name = url.pathSegments.last(); val sent = if (url.pathSegments[0] == "file") madeUpServer?.files?.get(name) else null
    val (kind, bytes) = when {
        sent != null -> { Thread.sleep(300); "application/octet-stream" to sent }
        name.endsWith(".wav") -> { Thread.sleep(1_200); "audio/wav" to humming() }
        name.endsWith(".pdf") -> { Thread.sleep(1_200); "application/pdf" to paper() }
        else -> { Thread.sleep(500); val (wide, high) = name.removeSuffix(".jpg").split('x').map { it.toIntOrNull() ?: 100 }; "image/jpeg" to ByteArrayOutputStream().also { hills(url.pathSegments[0].hashCode(), wide, high).compress(Bitmap.CompressFormat.JPEG, 88, it) }.toByteArray() }
    }
    Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("OK").body(bytes.toResponseBody(kind.toMediaType())).build()
}

private fun hills(seed: Int, wide: Int, high: Int): Bitmap {
    val out = Bitmap.createBitmap(wide, high, Bitmap.Config.ARGB_8888); val canvas = Canvas(out); val hue = (seed * 67 % 360).toFloat(); val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    fun color(by: Float, full: Float, light: Float) = Color.HSVToColor(floatArrayOf((hue + by + 360) % 360, full, light))
    paint.shader = LinearGradient(0f, 0f, 0f, high * 0.8f, color(0f, 0.55f, 0.62f), color(70f, 0.35f, 1f), Shader.TileMode.CLAMP); canvas.drawPaint(paint); paint.shader = null
    paint.color = color(60f, 0.12f, 1f); paint.maskFilter = BlurMaskFilter(wide * 0.02f, BlurMaskFilter.Blur.SOLID); canvas.drawCircle(wide * 0.68f, high * 0.36f, wide * 0.07f, paint); paint.maskFilter = null
    for (row in 0..4) {
        val path = Path().apply { moveTo(0f, high.toFloat()); for (x in 0..100) { val at = x / 100f; lineTo(at * wide, high * (0.5f + row * 0.1f + 0.05f * sin(at * (5 + row) + row * 1.7f + seed) + 0.02f * sin(at * 17 + row * 3))) }; lineTo(wide.toFloat(), high.toFloat()); close() }
        paint.color = color(20f - row * 12, 0.5f + row * 0.07f, 0.72f - row * 0.13f); canvas.drawPath(path, paint)
    }
    return out
}

/** Nine seconds of a voice, more or less. */
private fun humming(): ByteArray {
    val rate = 16_000; val count = rate * 9; val out = java.nio.ByteBuffer.allocate(44 + count * 2).order(java.nio.ByteOrder.LITTLE_ENDIAN)
    out.put("RIFF".toByteArray()).putInt(36 + count * 2).put("WAVEfmt ".toByteArray()).putInt(16).putShort(1).putShort(1).putInt(rate).putInt(rate * 2).putShort(2).putShort(16).put("data".toByteArray()).putInt(count * 2)
    for (i in 0 until count) { val at = i.toDouble() / rate; out.putShort((3_000 * sin(at * 2 * Math.PI * (180 + 40 * sin(at * 3))) * (0.6 + 0.4 * sin(at * 9))).toInt().toShort()) }
    return out.array()
}

private fun paper(): ByteArray { val all = PdfDocument(); val page = all.startPage(PdfDocument.PageInfo.Builder(400, 560, 1).create()); page.canvas.drawText("Spacing notes", 40f, 60f, Paint().apply { textSize = 22f }); all.finishPage(page); return ByteArrayOutputStream().also { all.writeTo(it); all.close() }.toByteArray() }
