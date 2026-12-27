package chat.inline.android

import chat.inline.core.data.Line
import chat.inline.core.data.Lines
import chat.inline.core.data.Sending
import chat.inline.protocol.Block
import chat.inline.protocol.BlockList
import chat.inline.protocol.BlockText
import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.Photo
import chat.inline.protocol.User
import chat.inline.timeline.Attached
import chat.inline.timeline.Mark
import chat.inline.timeline.Picture
import chat.inline.timeline.Piece
import chat.inline.timeline.Quote
import chat.inline.timeline.Reaction
import chat.inline.timeline.Replies
import chat.inline.timeline.Row
import java.time.LocalDate
import kotlin.math.abs

/** What there is to know about a chat beside its messages. */
data class Around(
    val me: Long,
    /** There are only two in it, so it is clear who writes. */
    val direct: Boolean,
    val people: Map<Long, User> = emptyMap(),
    /** The messages that others answer. Null: it is gone. */
    val quotes: Map<Long, Message?> = emptyMap(),
    /** What comes after it was new when the person came in. */
    val read: Long? = null,
    /** The message that the thread is about. */
    val about: Message? = null,
    val today: LocalDate = LocalDate.now(),
)

/** Makes the list's rows out of messages, newest first. For one list at a time: it keeps what it made for the next time. */
class Rows(private val words: Words) {
    private class Made(val message: Message, val pieces: List<Piece>)
    private var made = HashMap<Long, Made>()

    fun of(lines: Lines, around: Around): List<Row> {
        val all = lines.lines; val out = ArrayList<Row>(all.size + 8); val before = made; made = HashMap(); val days = all.map { words.times.date(it.message.date) }; val keys = HashSet<Long>()
        // The first new one. When it is the oldest one here, there can be more before it.
        val new = around.read?.let { read -> all.indexOfLast { it.sending == null && !it.message.out_ && it.message.id > read } }?.takeIf { it >= 0 && (it < all.size - 1 || lines.complete) }
        fun together(newer: Int, older: Int): Boolean {
            val a = all.getOrNull(newer)?.message ?: return false; val b = all.getOrNull(older)?.message ?: return false
            return a.from_id == b.from_id && days[newer] == days[older] && abs(a.date - b.date) <= TOGETHER && newer != new && notice(a) == null && notice(b) == null
        }
        all.forEachIndexed { i, line ->
            val message = line.message; val day = words.day(days[i], around.today)
            val notice = notice(message)
            out += if (notice != null) Row(line.key, kind = Row.Kind.Note, id = message.id, time = notice, day = day) else {
                val same = before[line.key]?.takeIf { it.message === message } ?: Made(message, pieces(message)); made[line.key] = same
                row(line, same.pieces, around, first = !together(i, i + 1), last = !together(i - 1, i), day)
            }
            if (i == new) out += Row(-1, kind = Row.Kind.Unread, time = words[R.string.new_messages], day = day)
            // Someone's clock can be wrong, and then a day comes twice.
            if (if (i == all.size - 1) lines.complete else days[i] != days[i + 1]) out += Row((-10 - days[i].toEpochDay()).let { if (keys.add(it)) it else -(1L shl 40) - message.id }, kind = Row.Kind.Day, time = day, day = day)
        }
        around.about?.takeIf { lines.complete }?.let { message ->
            val line = Line(-2, message)
            out += Row(-3, kind = Row.Kind.Note, time = words[if (all.isEmpty()) R.string.no_replies else R.string.replies_begin])
            // It is in another chat, where all that can be done with it is.
            out += row(line, pieces(message), around, first = true, last = true, words.day(words.times.date(message.date), around.today)).copy(id = 0, quote = null, replies = null, reactions = emptyList())
        }
        return out
    }

    private fun notice(message: Message) = message.service_message?.let(words::notice)

    private fun row(line: Line, pieces: List<Piece>, around: Around, first: Boolean, last: Boolean, day: String): Row {
        val message = line.message; val mine = message.out_ || message.from_id == around.me; val named = !mine && !around.direct; val user = around.people[message.from_id]
        return Row(
            line.key, mine, pieces, time(message), id = message.id,
            // While a name is on its way its place is kept: without one, the message would seem to be from whoever wrote the one before.
            sender = if (named && first) user?.let(words::name) ?: " " else null, face = if (named) user?.face() ?: Unknown else null, first = first, last = last, day = day,
            state = if (!mine) null else when (line.sending) { null -> Row.State.Sent; Sending.OnItsWay -> Row.State.Sending; Sending.Failed -> Row.State.Failed },
            unsent = when (line.sending) { null -> null; Sending.OnItsWay -> words[R.string.sending]; Sending.Failed -> words[R.string.failed_to_send] },
            quote = message.reply_to_msg_id?.let { quote(it, message, around) }, picture = picture(message), file = file(message), reactions = reactions(message, around),
            replies = message.replies?.takeIf { it.reply_count > 0 }?.let { r -> Replies(r.chat_id, words.count(R.plurals.replies, r.reply_count), faces = r.recent_replier_user_ids.take(3).mapNotNull { around.people[it]?.face() }, new = r.has_unread) },
            here = line.key != message.id,
        )
    }

    private fun time(message: Message): String { val time = words.times.time(message.date); return message.via?.name?.ifBlank { null }?.let { words.with(R.string.via, it, time) } ?: time }

    private fun quote(id: Long, message: Message, around: Around): Quote {
        if (id !in around.quotes) return Quote(id, " ", message.reply_quote ?: " ", "")
        val of = around.quotes[id] ?: return Quote(id, words[R.string.deleted_message], message.reply_quote ?: " ", "")
        val user = around.people[of.from_id]
        return Quote(id, if (of.out_ || of.from_id == around.me) words[R.string.you] else user?.let(words::name) ?: " ", message.reply_quote?.replace('\n', ' ') ?: words.preview(of), user?.face()?.seed ?: "")
    }

    private fun reactions(message: Message, around: Around): List<Reaction> = message.reactions?.reactions.orEmpty().groupBy { it.emoji }.map { (emoji, all) ->
        Reaction(emoji, all.size, all.any { it.user_id == around.me }, if (all.size <= 3) all.mapNotNull { around.people[it.user_id]?.face() }.takeIf { it.size == all.size }.orEmpty() else emptyList())
    }

    private fun picture(message: Message): Picture? {
        val media = message.media ?: return null; val video = media.video?.video; val photo = media.photo?.photo ?: video?.photo ?: return null
        val size = photo.best() ?: return null
        return Picture(photo, size.w, size.h, words.attached(message).orEmpty(), video?.takeIf { it.duration > 0 }?.let { words.length(it.duration) }, video?.cdn_url?.takeIf(::web))
    }

    private fun file(message: Message): Attached? {
        val media = message.media ?: return null
        media.document?.document?.let { return Attached(it.file_name.ifBlank { words[R.string.file] }, words.size(it.size), it.cdn_url?.takeIf(::web)) }
        media.voice?.voice?.let { return Attached(words[R.string.voice], words.length(it.duration), it.cdn_url?.takeIf(::web), voice = true) }
        // A video without a first picture.
        media.video?.video?.takeIf { it.photo?.best() == null }?.let { return Attached(words[R.string.video], words.length(it.duration), it.cdn_url?.takeIf(::web)) }
        return null
    }

    private fun pieces(message: Message): List<Piece> {
        val text = message.message.orEmpty(); val marks = marks(message).let { it + written(text, it) }; val media = message.media
        val from = listOfNotNull(message.fwd_from?.let { Piece(words[R.string.forwarded], Piece.Kind.Small) })
        // A kind of block this version can't show yet: the text has everything the sender wrote in words.
        val written = message.block_content?.blocks?.takeIf { it.isNotEmpty() }?.let { Pieces(text, marks).all(it) } ?: if (text.isEmpty()) emptyList() else listOf(Piece(text, marks = marks))
        if (written.isNotEmpty()) return from + written
        if (media?.nudge != null) return from + Piece("👋")
        return from + if (picture(message) != null || file(message) != null) emptyList() else listOf(Piece(words[R.string.unknown_content], Piece.Kind.Small))
    }

    private companion object { const val TOGETHER = 300L }
}

/** The largest one there is. */
fun Photo.best() = sizes.filter { it.cdn_url != null && it.w > 0 && it.h > 0 }.maxByOrNull { it.w.toLong() * it.h }

private fun web(address: String) = address.startsWith("https://") || address.startsWith("http://")

private fun marks(message: Message): List<Mark> = message.entities?.entities.orEmpty().mapNotNull {
    val kind = when (it.type) {
        MessageEntity.Type.TYPE_BOLD -> Mark.Kind.Bold
        MessageEntity.Type.TYPE_ITALIC -> Mark.Kind.Italic
        MessageEntity.Type.TYPE_UNDERLINE -> Mark.Kind.Underline
        MessageEntity.Type.TYPE_STRIKETHROUGH -> Mark.Kind.Strike
        MessageEntity.Type.TYPE_CODE, MessageEntity.Type.TYPE_PRE -> Mark.Kind.Code
        MessageEntity.Type.TYPE_MENTION, MessageEntity.Type.TYPE_URL, MessageEntity.Type.TYPE_TEXT_URL, MessageEntity.Type.TYPE_EMAIL, MessageEntity.Type.TYPE_USERNAME_MENTION, MessageEntity.Type.TYPE_PHONE_NUMBER,
        MessageEntity.Type.TYPE_THREAD, MessageEntity.Type.TYPE_THREAD_TITLE, MessageEntity.Type.TYPE_BOT_COMMAND, MessageEntity.Type.TYPE_GROUP_MENTION -> Mark.Kind.Link
        else -> return@mapNotNull null
    }
    val text = message.message.orEmpty(); val end = text.length.toLong()
    val from = it.offset.coerceIn(0, end).toInt(); val to = (it.offset + it.length).coerceIn(0, end).toInt()
    if (from < to) Mark(from, to, kind, address(it, text.substring(from, to))) else null
}

/** Web addresses that are just written out. The server marks only those that have words of their own. */
private fun written(text: String, marks: List<Mark>): List<Mark> = WEB.findAll(text).mapNotNull { found ->
    var end = found.range.last + 1; var extra = found.value.count { it == ')' } - found.value.count { it == '(' }
    // What ends a sentence isn't part of the address, nor is a bracket that was opened before it.
    while (text[end - 1] in ".,;:!?…*_~'\"‘’،؛؟۔।" || text[end - 1] == ')' && extra > 0) { if (text[end - 1] == ')') extra--; end-- }
    Mark(found.range.first, end, Mark.Kind.Link, text.substring(found.range.first, end)).takeIf { new -> marks.none { (it.kind == Mark.Kind.Link || it.kind == Mark.Kind.Code) && it.start < new.end && new.start < it.end } }
}.toList()

/** Chinese and Japanese have no spaces around an address. Quotation marks end it, but ’ can be in one. */
private const val INSIDE = "[^\\s<>\\[\\]{}。、，！？；：「」『』（）“”«»‹›]"
private val WEB = Regex("(?<![A-Za-z0-9_])https?://$INSIDE*[\\p{L}\\p{N}/]$INSIDE*", RegexOption.IGNORE_CASE)

/** Where a tap goes. Whoever wrote the message picks the address, so it can only be a web page or a mail. */
private fun address(entity: MessageEntity, text: String): String? = when (entity.type) {
    MessageEntity.Type.TYPE_URL -> if ("://" in text) text else "https://$text"
    MessageEntity.Type.TYPE_TEXT_URL -> entity.text_url?.url
    MessageEntity.Type.TYPE_EMAIL -> "mailto:$text"
    else -> null
}?.takeIf { address -> listOf("https://", "http://", "mailto:").any { address.startsWith(it, ignoreCase = true) } }

/** Blocks name ranges of the message's text, counted the way Kotlin counts. */
private class Pieces(private val text: String, private val marks: List<Mark>) {
    private val out = ArrayList<Piece>()

    /** Null when there is a block among them that can't be shown. */
    fun all(blocks: List<Block>): List<Piece>? = if (blocks.all { add(it, 0, null, false) }) out else null

    private fun add(block: Block, depth: Int, lead: String?, quoted: Boolean): Boolean {
        val body = if (quoted) Piece.Kind.Quote else Piece.Kind.Body
        when {
            block.paragraph != null -> add(block.paragraph!!, body, depth, lead)
            block.heading != null -> add(block.heading!!.text, Piece.Kind.Title, depth, lead)
            block.code != null -> add(block.code!!.text, Piece.Kind.Code, depth, null)
            block.footer != null -> add(block.footer!!, Piece.Kind.Small, depth, lead)
            block.separator != null -> Unit
            block.quote != null -> return block.quote!!.children.all { add(it, depth, null, true) }
            block.list != null -> return add(block.list!!, depth, quoted)
            else -> return false
        }
        return true
    }

    private fun add(list: BlockList, depth: Int, quoted: Boolean): Boolean = list.items.withIndex().all { (i, item) ->
        val lead = when { item.checked != null -> if (item.checked!!) "☑" else "☐"; list.kind == BlockList.Kind.KIND_ORDERED -> "${(list.start ?: 1) + i}."; else -> "•" }
        item.children.withIndex().all { (j, child) -> add(child, depth + if (child.list != null) 1 else 0, if (j == 0) lead else null, quoted) }
    }

    private fun add(range: BlockText?, kind: Piece.Kind, depth: Int, lead: String?) {
        val start = (range?.offset ?: 0).coerceIn(0, text.length.toLong()).toInt(); val end = (start + (range?.length ?: 0)).coerceIn(0, text.length.toLong()).toInt()
        val own = marks.mapNotNull { mark -> mark.copy(start = maxOf(mark.start, start) - start, end = minOf(mark.end, end) - start).takeIf { it.start < it.end && !(kind == Piece.Kind.Code && (it.kind == Mark.Kind.Code || it.kind == Mark.Kind.Link)) } }
        out += Piece(text.substring(start, end), kind, own, lead, depth)
    }
}
