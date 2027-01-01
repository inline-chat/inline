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
    /** Several that were sent together stand as one, the oldest first. */
    val pictures: List<Picture> = emptyList(),
    val files: List<Attached> = emptyList(),
    val cards: List<Card> = emptyList(),
    /** What someone's bot offers, row by row. */
    val buttons: List<List<Press>> = emptyList(),
    val reactions: List<Reaction> = emptyList(),
    val replies: Replies? = null,
    /** Who has seen to it, beside the time. */
    val acks: Acks? = null,
    /** Written on this phone: the list goes to it. */
    val here: Boolean = false,
    /** What was written before it isn't here yet. So it isn't clear where someone stands, and nobody has read up to it. */
    val early: Boolean = false,
    /** The messages that are shown as this one, the oldest first. */
    val ids: List<Long> = if (id > 0) listOf(id) else emptyList(),
) {
    enum class Kind { Message, Day, /** From here on nothing was read before. */ Unread, /** Something that happened in the chat. */ Note }
    enum class State { Sending, Sent, Failed }

    val failed get() = state == State.Failed
    private val plain get() = kind == Kind.Message && files.isEmpty() && cards.isEmpty() && buttons.isEmpty() && replies == null && !failed
    /** Nothing but a few emoji, which stand large and without a bubble, under what they answer. How many. */
    internal val emoji: Int get() = if (!plain || pieces.size != 1 || pieces[0].kind != Piece.Kind.Body || pieces[0].marks.isNotEmpty() || pictures.isNotEmpty()) 0 else emojiIn(pieces[0].text)
    /** Stands without a bubble too. */
    internal val sticker: Boolean get() = plain && quote == null && pieces.isEmpty() && pictures.size == 1 && pictures[0].sticker
    internal val large: Boolean get() = sticker || emoji > 0

    /** What a finger can touch, for a screen reader, which can't point at a part of a drawing: the words of each, and what it is. */
    internal val touches: List<Pair<String, Spot>> get() {
        val all = ArrayList<Pair<String, Spot>>()
        if (quote != null) all += "${quote.name}: ${quote.text}" to Spot.Quote(quote.id)
        pictures.forEachIndexed { i, it -> if (!it.sticker) all += (if (pictures.size > 1) "${it.title} ${i + 1}" else it.title) to Spot.Picture(it) }
        files.forEach { all += it.title to Spot.File(it) }
        for (piece in pieces) {
            if (piece.fold != null) all += piece.text to Spot.Fold(piece.fold)
            if (piece.picture != null) all += piece.picture.title to Spot.Picture(piece.picture)
            for (mark in piece.marks) if (mark.link != null && mark.kind != Mark.Kind.Code) all += piece.text.substring(mark.start, mark.end) to Spot.Link(mark.link)
        }
        cards.forEach { card -> card.link?.let { all += (card.title ?: card.under ?: it) to Spot.Link(it) } }
        buttons.forEach { line -> line.forEach { all += it.text to Spot.Press(it) } }
        reactions.forEach { all += "${it.emoji} ${it.count}" to Spot.Reaction(it.emoji) }
        if (replies != null) all += replies.text to Spot.Replies(replies.chat)
        if (acks != null) all += acks.act to Spot.Ack
        // Android tells the actions of a row apart by their words, and has room for 32 of them.
        val words = HashSet<String>(); return all.distinct().take(31).map { (say, spot) -> (if (words.add(say)) say else if (spot is Spot.Link) "$say, ${spot.to}" else "$say ${words.size}") to spot }
    }

    /** For a screen reader. */
    val spoken: String get() = (listOf(sender ?: face?.seed, quote?.let { "${it.name}: ${it.text}" }) + pictures.map { listOfNotNull(it.title, it.length).joinToString(" ") } + files.map { "${it.title}, ${it.under}" } + pieces.filter { it.text.isNotBlank() }.map { listOfNotNull(it.lead, it.text).joinToString(" ") } + cards.map { it.title ?: it.under } + reactions.map { "${it.emoji} ${it.count}" } + replies?.text + time + acks?.text + unsent).filterNot { it.isNullOrBlank() }.joinToString(", ")
}

/** Something that is measured by itself. While an answer grows, only the last piece changes. */
@Immutable data class Piece(
    val text: String, val kind: Kind = Kind.Body, val marks: List<Mark> = emptyList(), val lead: String? = null, val depth: Int = 0,
    /** A tap opens or closes what belongs to it. */ val fold: Fold? = null, val picture: Picture? = null,
    /** Its rows and what is in them. [text] has all of that too. */ val table: List<List<Cell>> = emptyList(),
) {
    enum class Kind { Body, Title, Small, Code, Quote, Table, /** A line across. */ Rule, Image }
}
/** [id] is its place among those of the message. */
@Immutable data class Fold(val id: Int, val open: Boolean)
@Immutable data class Cell(val text: String, val marks: List<Mark> = emptyList(), /** -1: where reading begins. 1: at the other side. */ val side: Int = -1)

@Immutable data class Mark(val start: Int, val end: Int, val kind: Kind, /** Where a tap goes. */ val link: String? = null) {
    enum class Kind { Bold, Italic, Underline, Strike, Code, Link, /** What a change of a file put in, and what it took out. */ Added, Removed }
}

/** The message that this one answers. */
@Immutable data class Quote(val id: Long, val name: String, val text: String, /** What the name's color is picked by. */ val seed: String)
/** A photo, or the first picture of a video. [source] is what gets it, and [key] says whose it is, for what is on its way. */
@Immutable data class Picture(val source: Any, val width: Int, val height: Int, val title: String, /** Of a video. */ val length: String? = null, val key: Long = 0, val video: Boolean = false, val sticker: Boolean = false)
@Immutable data class Attached(val title: String, val under: String, val key: Long = 0, /** Of a voice message. */ val voice: Voice? = null)
/** How loud it is, from 0 to 1, from its beginning to its end. */
@Immutable data class Voice(val seconds: Int, val loud: List<Float>)
/** What a link leads to, or a task that was made of a message. */
@Immutable data class Card(val link: String?, val title: String?, val under: String?, val picture: Picture? = null, /** The picture goes across the whole card. */ val large: Boolean = false, /** Something to be done. */ val task: Boolean = false)
/** One button. [id] is the bot's name for it. */
@Immutable data class Press(val id: String, val text: String, val under: String? = null, val look: Look = Look.Plain) { enum class Look { Plain, Main, Danger } }
@Immutable data class Reaction(val emoji: String, val count: Int, val mine: Boolean, /** Of a few. */ val faces: List<Face> = emptyList())
/** Those who said that they have seen to a message. [text] names them, and [act] says what a tap does, both for a screen reader. */
@Immutable data class Acks(val count: Int, val mine: Boolean, val text: String, val act: String, /** Of a few. */ val faces: List<Face> = emptyList())
/** The thread under a message. */
@Immutable data class Replies(val chat: Long, val text: String, val title: String? = null, val faces: List<Face> = emptyList(), val new: Boolean = false)

/**
 * What goes on right now with what is in the messages, by the keys of pictures and files. A row asks for it when it is drawn:
 * it changes many times a second, and nothing has to be measured for it.
 */
@Immutable data class Live(
    /** How much of a file has come, or gone out: from 0 to 1. */
    val parts: Map<Long, Float> = emptyMap(),
    /** The files that are on the phone. */
    val here: Set<Long> = emptySet(),
    val playing: Playing? = null,
    /** The buttons whose answer isn't here yet, with the row they are in. */
    val pressed: Set<Pair<Long, String>> = emptySet(),
)
/** The voice message that is played or was stopped in the middle: how much of it is over, and the time that says so. */
@Immutable data class Playing(val key: Long, val at: Float, val time: String, val on: Boolean)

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
