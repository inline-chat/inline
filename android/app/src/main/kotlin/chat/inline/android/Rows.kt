package chat.inline.android

import chat.inline.core.data.Line
import chat.inline.core.data.Sending
import chat.inline.protocol.Block
import chat.inline.protocol.BlockList
import chat.inline.protocol.BlockText
import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntity
import chat.inline.timeline.Mark
import chat.inline.timeline.Piece
import chat.inline.timeline.Row

/** The words that rows need. */
class Words(val sending: String, val notSent: String, val photo: String, val video: String, val voice: String, val file: String, val unknown: String, val nobody: String, val time: (Long) -> String)

/** Rows for the list, newest first like [lines]. [names] is null in a direct chat, where it is clear who writes. */
fun rows(lines: List<Line>, names: Map<Long, String>?, words: Words): List<Row> = lines.mapIndexed { i, line ->
    val message = line.message
    val first = lines.getOrNull(i + 1)?.message?.from_id != message.from_id
    val reactions = message.reactions?.reactions.orEmpty().groupBy { it.emoji }.map { (emoji, all) -> if (all.size > 1) "$emoji ${all.size}" else emoji }
    // While a name is on its way its place is kept: without one, the message would seem to be from whoever wrote the one before.
    val sender = names?.let { it[message.from_id] ?: " " }.takeIf { first && !message.out_ }
    val note = when (line.sending) { null -> words.time(message.date); Sending.OnItsWay -> words.sending; Sending.Failed -> words.notSent }
    Row(line.key, message.out_, sender, pieces(message, words), reactions, note, line.sending == Sending.Failed, here = line.key != message.id)
}

fun preview(message: Message, words: Words): String = message.message?.takeIf { it.isNotBlank() }?.replace('\n', ' ') ?: attached(message, words) ?: words.unknown

private fun attached(message: Message, words: Words): String? = message.media?.let {
    when { it.photo != null -> words.photo; it.video != null -> words.video; it.voice != null -> words.voice; it.document != null -> words.file; else -> null }
}

private fun pieces(message: Message, words: Words): List<Piece> {
    val text = message.message.orEmpty(); val marks = marks(message).let { it + written(text, it) }
    val media = listOfNotNull(attached(message, words)?.let { Piece("[$it]", Piece.Kind.Small) })
    // A kind of block this version can't show yet: the text has everything the sender wrote in words.
    val written = message.block_content?.blocks?.takeIf { it.isNotEmpty() }?.let { Pieces(text, marks).all(it) } ?: if (text.isEmpty()) emptyList() else listOf(Piece(text, marks = marks))
    return (media + written).ifEmpty { listOf(Piece(words.unknown, Piece.Kind.Small)) }
}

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
