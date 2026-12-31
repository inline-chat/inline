package chat.inline.android

import chat.inline.core.data.Line
import chat.inline.core.data.Lines
import chat.inline.core.data.Sending
import chat.inline.core.data.acks
import chat.inline.protocol.Message
import chat.inline.protocol.MessageAction
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.MessageFwdHeader
import chat.inline.protocol.Photo
import chat.inline.protocol.UrlPreview
import chat.inline.protocol.User
import chat.inline.timeline.Acks
import chat.inline.timeline.Attached
import chat.inline.timeline.Card
import chat.inline.timeline.Mark
import chat.inline.timeline.Picture
import chat.inline.timeline.Piece
import chat.inline.timeline.Press
import chat.inline.timeline.Quote
import chat.inline.timeline.Reaction
import chat.inline.timeline.Replies
import chat.inline.timeline.Row
import chat.inline.timeline.Voice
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
    /** What someone opened or closed by hand in what agents write, by the key of the row. */
    val open: Map<Long, Map<Int, Boolean>> = emptyMap(),
)

/** Makes the list's rows out of messages, newest first. For one list at a time: it keeps what it made for the next time. */
class Rows(private val words: Words) {
    private class Made(val message: Message, val open: Map<Int, Boolean>?, val pieces: List<Piece>)
    private var made = HashMap<Long, Made>()

    fun of(lines: Lines, around: Around): List<Row> {
        val all = lines.lines; val out = ArrayList<Row>(all.size + 8); val before = made; made = HashMap(); val days = all.map { words.times.date(it.message.date) }; val keys = HashSet<Long>()
        // The first new one. When it is the oldest one here, there can be more before it.
        val new = around.read?.let { read -> all.indexOfLast { it.sending == null && !it.message.out_ && it.message.id > read } }?.takeIf { it >= 0 && (it < all.size - 1 || lines.complete) }
        fun together(newer: Int, older: Int): Boolean {
            val a = all.getOrNull(newer)?.message ?: return false; val b = all.getOrNull(older)?.message ?: return false
            return a.from_id == b.from_id && days[newer] == days[older] && abs(a.date - b.date) <= TOGETHER && newer != new && notice(a) == null && notice(b) == null
        }
        var i = 0
        while (i < all.size) {
            val line = all[i]; val message = line.message; val day = words.day(days[i], around.today); val notice = notice(message); var end = i
            if (notice != null) out += Row(line.key, kind = Row.Kind.Note, id = message.id, time = notice, day = day)
            else {
                // Photos and files that were sent together are one row. Each is a message of its own, and more can still come.
                val group = message.grouped_id?.takeIf { it != 0L && message.fits() }
                if (group != null) while (end + 1 < all.size && end - i < MOST - 1 && end != new && days[end + 1] == days[i] && all[end + 1].message.let { it.grouped_id == group && it.from_id == message.from_id && it.fits() }) end++
                val items = (end downTo i).map { all[it] }
                val pieces = items.map { one ->
                    val open = around.open[one.key]; val same = before[one.key]?.takeIf { it.message === one.message && it.open == open } ?: Made(one.message, open, pieces(one.message, open.orEmpty())); made[one.key] = same; same.pieces
                }
                out += row(items, pieces.singleOrNull() ?: pieces.flatten(), around, first = !together(end, end + 1), last = !together(i - 1, i), day)
            }
            if (new != null && new in i..end) out += Row(-1, kind = Row.Kind.Unread, time = words[R.string.new_messages], day = day)
            // Someone's clock can be wrong, and then a day comes twice.
            if (if (end == all.size - 1) lines.complete else days[end] != days[end + 1]) out += Row((-10 - days[end].toEpochDay()).let { if (keys.add(it)) it else -(1L shl 40) - all[end].message.id }, kind = Row.Kind.Day, time = day, day = day)
            i = end + 1
        }
        around.about?.takeIf { lines.complete }?.let { message ->
            out += Row(-3, kind = Row.Kind.Note, time = words[if (all.isEmpty()) R.string.no_replies else R.string.replies_begin])
            // It is in another chat, where all that can be done with it is.
            out += row(listOf(Line(ABOUT, message)), pieces(message, around.open[ABOUT].orEmpty()), around, first = true, last = true, words.day(words.times.date(message.date), around.today)).copy(id = 0, ids = emptyList(), quote = null, reactions = emptyList(), buttons = emptyList(), acks = null, replies = message.chat_id.takeIf { it > 0 }?.let { Replies(it, words[R.string.show_in_chat]) })
        }
        return out
    }

    private fun notice(message: Message) = message.service_message?.let(words::notice)

    /** [items]: the messages that make up the row, the oldest first. What can be done with a message is done with the one that has the words, or else with the first. */
    private fun row(items: List<Line>, pieces: List<Piece>, around: Around, first: Boolean, last: Boolean, day: String): Row {
        val line = items.first(); val message = (items.find { !it.message.message.isNullOrBlank() } ?: line).message; val mine = message.out_ || message.from_id == around.me; val named = !mine && !around.direct; val user = around.people[message.from_id]
        val sending = if (items.any { it.sending == Sending.Failed }) Sending.Failed else items.firstNotNullOfOrNull { it.sending }; val from = line.message.fwd_from?.let { forwarded(it, around) }
        return Row(
            line.key, mine, if (from == null) pieces else listOf(from) + pieces, time(items.last().message), id = if (sending == null) message.id else 0,
            // While a name is on its way its place is kept: without one, the message would seem to be from whoever wrote the one before.
            sender = if (named && first) user?.let(words::name) ?: " " else null, face = if (named) user?.face() ?: Unknown else null, first = first, last = last, day = day,
            state = if (!mine) null else when (sending) { null -> Row.State.Sent; Sending.OnItsWay -> Row.State.Sending; Sending.Failed -> Row.State.Failed },
            unsent = when (sending) { null -> null; Sending.OnItsWay -> words[R.string.sending]; Sending.Failed -> words[R.string.failed_to_send] },
            quote = line.message.reply_to_msg_id?.let { quote(it, line.message, around) }, pictures = items.mapNotNull { picture(it.message, it.key) }, files = items.mapNotNull { file(it.message, it.key) }, cards = items.flatMap { cards(it.message, around) }, buttons = buttons(message),
            reactions = reactions(message, around),
            replies = message.replies?.takeIf { it.reply_count > 0 }?.let { r -> Replies(r.chat_id, words.count(R.plurals.replies, r.reply_count), faces = r.recent_replier_user_ids.take(3).mapNotNull { around.people[it]?.face() }, new = r.has_unread) },
            acks = if (sending == null) acks(message, around) else null, here = line.key != line.message.id, ids = items.map { it.message.id }.filter { it > 0 },
        )
    }

    private fun forwarded(from: MessageFwdHeader, around: Around): Piece = Piece(around.people[from.from_id]?.let { words.with(R.string.forwarded_from, words.name(it)) } ?: words[R.string.forwarded], Piece.Kind.Small)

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

    private fun acks(message: Message, around: Around): Acks? {
        val all = message.acks.ifEmpty { return null }; val mine = all.any { it.user_id == around.me }
        fun name(id: Long) = if (id == around.me) words[R.string.you] else around.people[id].let { it?.first_name?.trim()?.ifEmpty { null } ?: words.name(it) }
        val some = if (all.size <= 3) all.map { name(it.user_id) } else all.take(2).map { name(it.user_id) } + words.count(R.plurals.others, all.size - 2)
        return Acks(all.size, mine, words.with(R.string.acked_by, some.joinToString(", ")), words[if (mine) R.string.unack else R.string.ack], if (all.size <= 3) all.mapNotNull { around.people[it.user_id]?.face() }.takeIf { it.size == all.size }.orEmpty() else emptyList())
    }

    private fun picture(message: Message, key: Long): Picture? {
        val media = message.media ?: return null; val video = media.video?.video; val photo = media.photo?.photo ?: video?.photo ?: return null
        val size = photo.best() ?: return null
        return Picture(Owned(photo, message.whose()), size.w, size.h, words.attached(message).orEmpty(), video?.takeIf { it.duration > 0 }?.let { words.length(it.duration) }, key, video = video != null, sticker = message.is_sticker == true && video == null)
    }

    private fun file(message: Message, key: Long): Attached? {
        val media = message.media ?: return null
        media.document?.document?.let { return Attached(it.file_name.ifBlank { words[R.string.file] }, words.size(it.size), key) }
        media.voice?.voice?.let { return Attached(words[R.string.voice], words.length(it.duration), key, Voice(it.duration, it.waveform.toByteArray().map { level -> (level.toInt() and 0xFF) / 255f })) }
        // A video without a first picture.
        media.video?.video?.takeIf { it.photo?.best() == null }?.let { return Attached(words[R.string.video], words.length(it.duration), key) }
        return null
    }

    /** What links lead to, and tasks that were made of the message. */
    private fun cards(message: Message, around: Around): List<Card> = message.attachments?.attachments.orEmpty().mapNotNull { one ->
        one.external_task?.let { task ->
            val who = around.people[task.assigned_user_id]?.let { it.first_name?.trim()?.ifEmpty { null } ?: words.name(it) } ?: return@mapNotNull null
            return@mapNotNull Card(task.url.takeIf(::web), task.title.ifBlank { task.number }, words.with(if (task.application.equals("linear", ignoreCase = true)) R.string.made_issue else R.string.will_do, who), task = true)
        }
        val page = one.url_preview ?: return@mapNotNull null; val photo = page.photo ?: page.media?.photo ?: page.media?.video?.photo; val size = photo?.best(); val video = page.media_type == UrlPreview.MediaType.MEDIA_TYPE_VIDEO; val length = page.duration?.takeIf { it > 0 }?.let { words.length(it.toInt()) }
        val about = page.description?.replace(Regex("\\s+"), " ")?.trim()?.take(110)?.ifEmpty { null }; val site = page.site_name?.ifBlank { null } ?: page.display_url?.ifBlank { null } ?: page.provider?.ifBlank { null }
        val title = page.title?.replace(Regex("\\s+"), " ")?.trim()?.ifEmpty { null } ?: page.author?.ifBlank { null } ?: about ?: page.url
        Card(page.url?.takeIf(::web), title, listOfNotNull(site, length, about.takeIf { it != title }).joinToString(" • ").ifEmpty { null }, size?.let { Picture(Owned(photo, message.whose()), it.w, it.h, words[R.string.photo], length, video = video) }, large = page.layout?.let { it.has_large_media && it.show_large_media } ?: video)
    }

    /** Only those that this version knows how to press. */
    private fun buttons(message: Message): List<List<Press>> = message.actions?.rows.orEmpty().take(8).map { row ->
        row.actions.filter { it.action_id.isNotBlank() && it.text.isNotBlank() && (it.callback != null || it.copy_text != null || it.open_url != null || it.open_link != null || it.compose != null) }.take(8).map {
            Press(it.action_id, it.text.trim(), it.subtitle?.trim()?.ifEmpty { null }, when (it.style) { MessageAction.Style.STYLE_PRIMARY -> Press.Look.Main; MessageAction.Style.STYLE_DESTRUCTIVE -> Press.Look.Danger; else -> Press.Look.Plain })
        }
    }.filter { it.isNotEmpty() } + /* Nobody waits for an answer to a copy. */ (if (message.id > 0 && message.fwd_from == null) message.forms() else emptyList()).filter { !it.closed && it.form_id.isNotBlank() && it.fields.isNotEmpty() }.map { listOf(Press(FORM + it.form_id, words[R.string.form_answer], look = Press.Look.Main)) }

    private fun pieces(message: Message, open: Map<Int, Boolean>): List<Piece> {
        val text = message.message.orEmpty(); val marks = marks(message).let { it + written(text, it) }; val media = message.media
        val written = message.block_content?.blocks?.takeIf { it.isNotEmpty() }?.let { Blocks(text, marks, words, message.whose(), open).all(it) }?.ifEmpty { null } ?: if (text.isEmpty()) emptyList() else listOf(Piece(text, marks = marks))
        if (written.isNotEmpty()) return written
        if (media?.nudge != null) return listOf(Piece("👋"))
        return if (picture(message, 0) != null || file(message, 0) != null) emptyList() else listOf(Piece(words[R.string.unknown_content], Piece.Kind.Small))
    }

    companion object { private const val TOGETHER = 300L; private const val MOST = 10; /** The key of the row with the message that a thread is about. */ const val ABOUT = -2L; /** Before the name of a form, for the button that opens it. */ const val FORM = "form " }
}

internal fun Message.whose() = Whose.Message(chat_id, id)

/** It can stand beside others that were sent with it. */
private fun Message.fits() = is_sticker != true && (media?.photo != null || media?.video != null || media?.document != null)

/** The largest one there is. */
fun Photo.best() = sizes.filter { it.cdn_url != null && it.w > 0 && it.h > 0 }.maxByOrNull { it.w.toLong() * it.h }

private fun web(address: String) = address.startsWith("https://", ignoreCase = true) || address.startsWith("http://", ignoreCase = true)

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

/** The web pages that it names, in the order they come. */
internal fun Message.links(): List<String> = marks(this).let { it + written(message.orEmpty(), it) }.sortedBy { it.start }.mapNotNull { it.link?.takeIf(::web) }.distinct()

/** Chinese and Japanese have no spaces around an address. Quotation marks end it, but ’ can be in one. */
private const val INSIDE = "[^\\s<>\\[\\]{}。、，！？；：「」『』（）“”«»‹›]"
private val WEB = Regex("(?<![A-Za-z0-9_])https?://$INSIDE*[\\p{L}\\p{N}/]$INSIDE*", RegexOption.IGNORE_CASE)

/** Where a tap goes. Whoever wrote the message picks the address, so it can only be a web page or a mail, or something in the app that says itself what it is. */
private fun address(entity: MessageEntity, text: String): String? = when (entity.type) {
    MessageEntity.Type.TYPE_MENTION -> entity.mention?.user_id?.let { "$PERSON$it" }
    MessageEntity.Type.TYPE_THREAD -> entity.thread?.chat_id?.let { "$CHAT$it" }
    MessageEntity.Type.TYPE_THREAD_TITLE -> entity.thread_title?.let { "$THREAD${it.space_id}:${it.title}" }
    // It goes into the field and isn't sent by itself: many of them want to know more.
    MessageEntity.Type.TYPE_BOT_COMMAND -> "$SAY$text "
    MessageEntity.Type.TYPE_PHONE_NUMBER, MessageEntity.Type.TYPE_CODE -> "$COPY$text"
    else -> when (entity.type) { MessageEntity.Type.TYPE_URL -> if ("://" in text) text else "https://$text"; MessageEntity.Type.TYPE_TEXT_URL -> entity.text_url?.url; MessageEntity.Type.TYPE_EMAIL -> "mailto:$text"; else -> null }?.takeIf { address -> web(address) || address.startsWith("mailto:", ignoreCase = true) }
}
