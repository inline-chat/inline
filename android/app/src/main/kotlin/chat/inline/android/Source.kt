package chat.inline.android

import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.MessageEntity.Type

/** A message as someone would have written it, for editing: what is bold there has its stars again. The server reads them like those of a new one. */
object Source {
    private val signs = mapOf(Type.TYPE_BOLD to "**", Type.TYPE_ITALIC to "_", Type.TYPE_STRIKETHROUGH to "~~", Type.TYPE_CODE to "`")
    /** What isn't in the words themselves. */
    private val kept = setOf(Type.TYPE_MENTION, Type.TYPE_USERNAME_MENTION, Type.TYPE_GROUP_MENTION, Type.TYPE_THREAD, Type.TYPE_THREAD_TITLE)

    fun of(message: Message): String {
        val text = message.message.orEmpty(); val opens = HashMap<Int, StringBuilder>(); val closes = HashMap<Int, StringBuilder>()
        // The longer ones go around the shorter ones.
        val all = message.entities?.entities.orEmpty().filter { it.offset >= 0 && it.length > 0 && it.offset + it.length <= text.length }.sortedWith(compareByDescending<MessageEntity> { it.length }.thenBy { it.type.value })
        for (one in all) {
            // A mark holds only if it stands right at a word.
            var from = one.offset.toInt(); var to = (one.offset + one.length).toInt()
            if (one.type != Type.TYPE_PRE) { while (from < to && text[from].isWhitespace()) from++; while (to > from && text[to - 1].isWhitespace()) to-- }
            if (from == to) continue
            val (open, close) = signs[one.type]?.let { it to it } ?: when (one.type) {
                Type.TYPE_PRE -> "```${one.pre?.language.orEmpty()}\n" to if (text[to - 1] == '\n') "```" else "\n```"
                Type.TYPE_TEXT_URL -> one.text_url?.url?.let { "[" to "]($it)" }
                else -> null
            } ?: continue
            opens.getOrPut(from) { StringBuilder() }.append(open); closes.getOrPut(to) { StringBuilder() }.insert(0, close)
        }
        if (opens.isEmpty()) return text
        return buildString { for (i in 0..text.length) { closes[i]?.let(::append); opens[i]?.let(::append); if (i < text.length) append(text[i]) } }
    }

    /** Who was mentioned and still is, by where that stands in the new [text]. */
    fun kept(message: Message, text: String): MessageEntities? {
        val old = message.message.orEmpty(); var from = 0
        return message.entities?.entities.orEmpty().filter { it.type in kept && it.offset >= 0 && it.length > 0 && it.offset + it.length <= old.length }.sortedBy { it.offset }.mapNotNull { one ->
            val at = text.indexOf(old.substring(one.offset.toInt(), (one.offset + one.length).toInt()), from); if (at < 0) null else { from = at + one.length.toInt(); one.copy(offset = at.toLong()) }
        }.takeIf { it.isNotEmpty() }?.let { MessageEntities(it) }
    }
}
