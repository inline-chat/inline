package chat.inline.android

import android.graphics.Bitmap
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Shader
import androidx.compose.runtime.Composable
import chat.inline.fixtures.MADE_UP_PICTURES
import chat.inline.fixtures.madeUpAccount
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import java.io.ByteArrayOutputStream
import kotlin.math.sin

/** Opens an account with made-up chats, from a server inside the app. */
val demo: (suspend (Core) -> Unit)? get() = { core -> core.openDemo(::madeUpAccount) }
/** A page with every part of the interface, to look at them all together. */
val parts: (@Composable (() -> Unit) -> Unit)? get() = { onBack -> PartsScreen(onBack) }

/** Draws the made-up account's pictures instead of getting them: hills in the evening, of another color each. */
val madeUpPictures: Interceptor? get() = Interceptor { chain ->
    val url = chain.request().url; if (url.host != MADE_UP_PICTURES) return@Interceptor chain.proceed(chain.request())
    Thread.sleep(500)
    val (wide, high) = url.pathSegments.last().removeSuffix(".jpg").split('x').map { it.toIntOrNull() ?: 100 }; val bytes = ByteArrayOutputStream().also { hills(url.pathSegments[0].hashCode(), wide, high).compress(Bitmap.CompressFormat.JPEG, 88, it) }.toByteArray()
    Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("OK").body(bytes.toResponseBody("image/jpeg".toMediaType())).build()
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
