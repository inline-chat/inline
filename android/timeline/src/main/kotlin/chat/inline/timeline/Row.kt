package chat.inline.timeline

import androidx.compose.runtime.Immutable

/** A message as a list shows it. Newest first in every list. */
@Immutable data class Row(
    /** Stays the same from sending to sent. */
    val key: Long,
    val out: Boolean,
    /** Set on the first of several messages by the same person. */
    val sender: String?,
    val pieces: List<Piece>,
    val reactions: List<String>,
    val note: String,
    val failed: Boolean = false,
    /** Written on this phone: the list goes to it. */
    val here: Boolean = false,
) {
    /** The links as actions for a screen reader: the words of each, and where it goes. */
    internal val links: List<Pair<String, String>> get() {
        val all = pieces.flatMap { piece -> piece.marks.mapNotNull { mark -> mark.link?.let { piece.text.substring(mark.start, mark.end) to it } } }.distinct()
        // Android tells the actions of a row apart by their words, and Compose throws at the 32nd.
        return all.take(31).map { (words, to) -> (if (all.count { it.first == words } > 1) "$words, $to" else words) to to }
    }

    /** For a screen reader. */
    val spoken: String get() = (listOfNotNull(sender?.ifBlank { null }) + pieces.map { listOfNotNull(it.lead, it.text).joinToString(" ") } + reactions + note).joinToString(", ")
}

/** Text that is measured by itself. While an answer grows, only the last piece changes. */
@Immutable data class Piece(val text: String, val kind: Kind = Kind.Body, val marks: List<Mark> = emptyList(), val lead: String? = null, val depth: Int = 0) {
    enum class Kind { Body, Title, Small, Code, Quote }
}

@Immutable data class Mark(val start: Int, val end: Int, val kind: Kind, /** Where a tap goes. */ val link: String? = null) {
    enum class Kind { Bold, Italic, Underline, Strike, Code, Link }
}

/** Colors and sizes of a list. Sizes are in sp and dp. */
@Immutable data class Look(
    val text: Int, val quiet: Int, val link: Int, val name: Int, val failed: Int,
    val background: Int, val incoming: Int, val outgoing: Int, val inset: Int,
    val body: Float = 16f, val title: Float = 18f, val code: Float = 13f, val small: Float = 12f,
) {
    companion object {
        val Light = Look(0xFF111111.toInt(), 0xFF6B6B70.toInt(), 0xFF1565C0.toInt(), 0xFF7A3CE0.toInt(), 0xFFC62828.toInt(), 0xFFFFFFFF.toInt(), 0xFFF0F0F3.toInt(), 0xFFD7E8FF.toInt(), 0x14000000)
        val Dark = Look(0xFFECECEE.toInt(), 0xFF9A9AA0.toInt(), 0xFF82B4FF.toInt(), 0xFFB794FF.toInt(), 0xFFFF8A80.toInt(), 0xFF111113.toInt(), 0xFF242428.toInt(), 0xFF1D3A5F.toInt(), 0x1FFFFFFF)
    }
}
