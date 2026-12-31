package chat.inline.android

import androidx.compose.runtime.Composable
import okhttp3.Interceptor

/** Release builds have no made-up account. */
val demo: (suspend (Core) -> Unit)? get() = null
/** So nobody has to draw its pictures. */
val madeUpPictures: Interceptor? get() = null
/** And no page with every part of the interface. */
val parts: (@Composable (() -> Unit) -> Unit)? get() = null
