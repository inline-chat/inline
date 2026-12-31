package chat.inline.android

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.storage.StorageManager
import java.io.File
import java.io.IOException
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * What someone can copy and send when the app misbehaves: which app and phone it is, how the app ended the last times, and what
 * it noted. An error can have words of a message in it, or a name, so only what kind it was and where it happened is kept.
 */
class Report(private val context: Context) {
    private val folder get() = File(context.filesDir, "crashes")

    /** Keeps where the app crashed. Android itself forgets that. */
    fun watch() {
        val before = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, trouble ->
            try { folder.mkdirs(); File(folder, "${System.currentTimeMillis()}").writeText("$NAME on ${thread.name}\n${where(trouble)}"); folder.listFiles().orEmpty().sortedByDescending { it.name }.drop(MOST).forEach { it.delete() } } catch (_: Throwable) {}
            before?.uncaughtException(thread, trouble)
        }
    }

    suspend fun text(): String = withContext(Dispatchers.IO) { buildString {
        val memory = ActivityManager.MemoryInfo().also { context.getSystemService(ActivityManager::class.java).getMemoryInfo(it) }
        appendLine(NAME); appendLine("${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE} (${Build.VERSION.SDK_INT}), ${Build.SUPPORTED_ABIS.first()}, ${memory.totalMem shr 20} MB, ${context.getSystemService(StorageManager::class.java).let { try { it.getAllocatableBytes(it.getUuidForPath(context.filesDir)) } catch (_: IOException) { 0 } } shr 20} MB free")
        for (one in context.getSystemService(ActivityManager::class.java).getHistoricalProcessExitReasons(null, 0, 10)) ENDS[one.reason]?.let { appendLine("${Instant.ofEpochMilli(one.timestamp)} ended: $it") }
        for (one in folder.listFiles().orEmpty().sortedBy { it.name }) { appendLine(); appendLine("${one.name.toLongOrNull()?.let(Instant::ofEpochMilli)} crashed"); append(try { one.readText().take(8_000) } catch (_: IOException) { "" }) }
        // An app sees only its own lines there.
        appendLine(); append(try { ProcessBuilder("logcat", "-d", "-v", "time", "-t", "400", "-s", "Inline:V").redirectErrorStream(true).start().inputStream.bufferedReader().use { it.readText() } } catch (_: IOException) { "" })
    } }

    companion object {
        private const val MOST = 5
        private val NAME = "Inline ${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE}) ${BuildConfig.BUILD_TYPE} ${BuildConfig.COMMIT}".trim()
        private val ENDS = mapOf(ApplicationExitInfo.REASON_CRASH to "crash", ApplicationExitInfo.REASON_CRASH_NATIVE to "native crash", ApplicationExitInfo.REASON_ANR to "not responding", ApplicationExitInfo.REASON_INITIALIZATION_FAILURE to "didn't start", ApplicationExitInfo.REASON_LOW_MEMORY to "low memory", ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE to "used too much")

        /** Which errors they were, one the cause of the other, and where. Not what they say. */
        internal fun where(trouble: Throwable): String = buildString {
            val seen = HashSet<Throwable>(); var now: Throwable? = trouble
            while (now != null && seen.add(now) && seen.size <= 6) { appendLine("${if (seen.size > 1) "caused by " else ""}${now.javaClass.name}"); for (one in now.stackTrace.take(40)) appendLine("  at $one"); now = now.cause }
        }
    }
}
