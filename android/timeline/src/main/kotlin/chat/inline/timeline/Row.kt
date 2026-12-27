package chat.inline.timeline

import androidx.compose.runtime.Immutable
import chat.inline.ui.Face

/** One line of the list: a message, or something between messages. Newest first. */
@Immutable data class Row(
    /** Stays the same from sending to sent. */
    val key: Long,
    val out: Boolean = false,
    val pieces: List<Piece> = emptyList(),
    /** When it was, or why it isn't sent. */
    val time: String = "",
    val kind: Kind = Kind.Message,
    /** The server's number of the message. 0: it has none yet. */
    val id: Long = 0,
    /** Above the first of several by the same person, where it isn't clear who writes. */
    val sender: String? = null,
    /** Beside the last of them. All of them have it, so that it can stay in sight. */
    val face: Face? = null,
    /** Whether others by the same person stand right above it and right below. */
    val first: Boolean = true, val last: Boolean = true,
    /** The day it was written, shown while someone scrolls. */
    val day: String = "",
    val state: State? = null,
    /** Why it isn't with the others yet, for a screen reader. */
    val unsent: String? = null,
    val quote: Quote? = null,
    val picture: Picture? = null,
    val file: Attached? = null,
    val reactions: List<Reaction> = emptyList(),
    val replies: Replies? = null,
    /** Written on this phone: the list goes to it. */
    val here: Boolean = false,
) {
    enum class Kind { Message, Day, /** From here on nothing was read before. */ Unread, /** Something that happened in the chat. */ Note }
    enum class State { Sending, Sent, Failed }

    val failed get() = state == State.Failed
    /** Nothing but a few emoji, which stand large and without a bubble. How many. */
    internal val emoji: Int get() = if (kind != Kind.Message || pieces.size != 1 || pieces[0].kind != Piece.Kind.Body || pieces[0].marks.isNotEmpty() || quote != null || picture != null || file != null || replies != null || failed) 0 else emojiIn(pieces[0].text)

    /** The links as actions for a screen reader: the words of each, and where it goes. */
    internal val links: List<Pair<String, String>> get() {
        val all = (listOfNotNull(file?.link?.let { file.title to it }) + pieces.flatMap { piece -> piece.marks.mapNotNull { mark -> mark.link?.let { piece.text.substring(mark.start, mark.end) to it } } }).distinct()
        // Android tells the actions of a row apart by their words, and has room for 32 of them.
        return all.take(31).map { (words, to) -> (if (all.count { it.first == words } > 1) "$words, $to" else words) to to }
    }

    /** For a screen reader. */
    val spoken: String get() = (listOf(sender ?: face?.seed, quote?.let { "${it.name}: ${it.text}" }, picture?.title, file?.title) + pieces.map { listOfNotNull(it.lead, it.text).joinToString(" ") } + reactions.map { "${it.emoji} ${it.count}" } + replies?.text + time + unsent).filterNot { it.isNullOrBlank() }.joinToString(", ")
}

/** Text that is measured by itself. While an answer grows, only the last piece changes. */
@Immutable data class Piece(val text: String, val kind: Kind = Kind.Body, val marks: List<Mark> = emptyList(), val lead: String? = null, val depth: Int = 0) {
    enum class Kind { Body, Title, Small, Code, Quote }
}

@Immutable data class Mark(val start: Int, val end: Int, val kind: Kind, /** Where a tap goes. */ val link: String? = null) {
    enum class Kind { Bold, Italic, Underline, Strike, Code, Link }
}

/** The message that this one answers. */
@Immutable data class Quote(val id: Long, val name: String, val text: String, /** What the name's color is picked by. */ val seed: String)
/** A photo, or the first picture of a video. [source] is what gets it. */
@Immutable data class Picture(val source: Any, val width: Int, val height: Int, val title: String, /** Of a video. */ val length: String? = null, /** Where a tap goes, if it isn't shown here. */ val link: String? = null)
@Immutable data class Attached(val title: String, val under: String, val link: String?, val voice: Boolean = false)
@Immutable data class Reaction(val emoji: String, val count: Int, val mine: Boolean, /** Of a few. */ val faces: List<Face> = emptyList())
/** The thread under a message. */
@Immutable data class Replies(val chat: Long, val text: String, val title: String? = null, val faces: List<Face> = emptyList(), val new: Boolean = false)

/** How many there are, if there is nothing else. */
internal fun emojiIn(text: String): Int {
    if (text.isEmpty() || text.length > 120) return 0
    val signs = java.text.BreakIterator.getCharacterInstance().apply { setText(text) }; var count = 0; var from = 0
    while (true) {
        val to = signs.next(); if (to == java.text.BreakIterator.DONE) return count
        val sign = text.substring(from, to); from = to
        if (sign.isBlank()) continue
        if (!isEmoji(sign)) return 0 else count++
    }
}

private fun isEmoji(sign: String): Boolean { val first = sign.codePointAt(0); return first in 0x1F000..0x1FBFF || first >= 0x203C && '\uFE0F' in sign || first in EMOJI && '\uFE0E' !in sign }
/** Those of the older signs that are pictures by themselves. */
private val EMOJI: Set<Int> = "⌚⌛⏩⏪⏫⏬⏰⏳◽◾☔☕♈♉♊♋♌♍♎♏♐♑♒♓♿⚓⚡⚪⚫⚽⚾⛄⛅⛎⛔⛪⛲⛳⛵⛺⛽✅✊✋✨❌❎❓❔❕❗➕➖➗➰➿⬛⬜⭐⭕".codePoints().toArray().toSet()
