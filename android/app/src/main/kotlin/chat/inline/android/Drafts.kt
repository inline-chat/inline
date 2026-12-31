package chat.inline.android

import android.content.SharedPreferences
import android.util.Base64
import chat.inline.protocol.MessageMedia
import java.io.File
import java.io.IOException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** What was begun and not sent, by chat. It stays on this phone, and goes when the person signs out. */
class Drafts(private val kept: SharedPreferences) {
    private val _all = MutableStateFlow(kept.all.mapNotNull { (chat, text) -> chat.toLongOrNull()?.let { id -> (text as? String)?.let { id to it } } }.toMap())
    val all: StateFlow<Map<Long, String>> = _all.asStateFlow()

    /** Who is mentioned by name in it. The text alone doesn't say who that is. */
    fun names(chat: Long): List<Named> = kept.getString("$chat$NAMES", null).orEmpty().split(';').mapNotNull { one -> one.split(',').mapNotNull { it.toLongOrNull() }.takeIf { it.size == 3 }?.let { (from, length, person) -> Named(from.toInt(), length.toInt(), person) } }

    fun set(chat: Long, text: String, names: List<Named> = emptyList()) {
        val new = text.trim().ifEmpty { null }; if (_all.value[chat]?.trim() == new && names(chat) == names) return
        _all.update { if (new == null) it - chat else it + (chat to text) }
        kept.edit { if (new == null) remove("$chat") else putString("$chat", text); if (new == null || names.isEmpty()) remove("$chat$NAMES") else putString("$chat$NAMES", names.joinToString(";") { "${it.from},${it.length},${it.person}" }) }
    }

    /** A voice message that isn't sent yet. The file lies in the recorder's [folder]. */
    fun voice(chat: Long, folder: File): Spoken? = kept.getString("$chat$VOICE", null)?.split('|')?.takeIf { it.size == 3 }?.let { (name, millis, loud) -> File(folder, name).takeIf { it.isFile }?.let { file -> Spoken(file, millis.toLongOrNull() ?: 0, Base64.decode(loud, Base64.NO_WRAP)) } }
    fun voice(chat: Long, new: Spoken?) = kept.edit(now = true) { if (new == null) remove("$chat$VOICE") else putString("$chat$VOICE", "${new.file.name}|${new.millis}|${Base64.encodeToString(new.loud, Base64.NO_WRAP)}") }
    /**
     * Photos and files that aren't sent yet, one to a line. What isn't ready yet isn't kept, since it was only just picked, but
     * for a video that is being made smaller: that can take minutes.
     */
    internal fun files(chat: Long, all: List<Picked>) {
        val new = all.mapNotNull { one ->
            fun line(file: String, first: String, media: MessageMedia) = listOf(one.how.name, packed(one.name.toByteArray()), packed(one.under.toByteArray()), "${one.video}", file, first, packed(media.encode())).joinToString("|")
            one.parcel?.let { line(it.file.name, it.first?.name.orEmpty(), it.media) } ?: one.waiting?.let { line(it.name, "${one.tries}", MessageMedia()) }
        }.joinToString("\n").ifEmpty { null }
        if (new != kept.getString("$chat$FILES", null)) kept.edit { if (new == null) remove("$chat$FILES") else putString("$chat$FILES", new) }
    }
    /** Reads them from the disk. */
    internal fun files(chat: Long, attach: Attach): List<Picked> = kept.getString("$chat$FILES", null)?.split('\n').orEmpty().mapNotNull { line ->
        val all = line.split('|'); if (all.size != 7) return@mapNotNull null
        try { attach.again(Picked.How.valueOf(all[0]), String(unpacked(all[1])), String(unpacked(all[2])), all[3].toBoolean(), all[4], all[5].ifEmpty { null }, MessageMedia.ADAPTER.decode(unpacked(all[6]))) } catch (_: IOException) { null } catch (_: IllegalArgumentException) { null }
    }
    /** Waits until all of it is on the disk. */
    fun settle() { kept.edit().commit() }
    private fun packed(it: ByteArray) = Base64.encodeToString(it, Base64.NO_WRAP); private fun unpacked(it: String) = Base64.decode(it, Base64.NO_WRAP)
    /** The names of all of them. */
    fun files(): Set<String> = kept.all.filterKeys { it.endsWith(FILES) }.values.flatMapTo(HashSet()) { "$it".split('\n').flatMap { line -> line.split('|').let { all -> listOfNotNull(all.getOrNull(4), all.getOrNull(5)) } } }
    /** The names of all their files. */
    fun voices(): Set<String> = kept.all.filterKeys { it.endsWith(VOICE) }.values.mapTo(HashSet()) { "$it".substringBefore('|') }

    private companion object { const val NAMES = " names"; const val VOICE = " voice"; const val FILES = " files" }
}
