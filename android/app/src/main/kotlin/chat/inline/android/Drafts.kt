package chat.inline.android

import android.content.SharedPreferences
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update

/** What was begun and not sent, by chat. It stays on this phone, and goes when the person signs out. */
class Drafts(private val kept: SharedPreferences) {
    private val _all = MutableStateFlow(kept.all.mapNotNull { (chat, text) -> chat.toLongOrNull()?.let { id -> (text as? String)?.let { id to it } } }.toMap())
    val all: StateFlow<Map<Long, String>> = _all.asStateFlow()

    fun set(chat: Long, text: String) {
        val new = text.trim().ifEmpty { null }; if (_all.value[chat]?.trim() == new) return
        _all.update { if (new == null) it - chat else it + (chat to text) }
        kept.edit { if (new == null) remove("$chat") else putString("$chat", text) }
    }
}
