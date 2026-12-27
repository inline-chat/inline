package chat.inline.android

import android.annotation.SuppressLint
import android.content.SharedPreferences
import kotlinx.coroutines.delay
import java.io.IOException

/** One change, all of it or nothing. With [now] it is on disk when this returns. */
@SuppressLint("ApplySharedPref")
internal inline fun SharedPreferences.edit(now: Boolean = false, change: SharedPreferences.Editor.() -> Unit) { val new = edit(); new.change(); if (now) new.commit() else new.apply() }

/** Reads something that can be out of reach for a moment. Throws what the last try did. */
internal suspend fun <T> patiently(waits: List<Long> = listOf(50, 200, 500, 1_000, 2_000, 4_000), read: () -> T): T {
    for (wait in waits) try { return read() } catch (_: IOException) { delay(wait) }
    return read()
}
