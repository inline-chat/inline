package chat.inline.android

import android.content.SharedPreferences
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

    private companion object { const val NAMES = " names" }
}
