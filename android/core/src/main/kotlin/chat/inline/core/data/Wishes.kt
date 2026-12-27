package chat.inline.core.data

import chat.inline.protocol.Chat
import chat.inline.protocol.Dialog
import chat.inline.protocol.Message

/**
 * Something that was done here and that the server hasn't confirmed. The screens show it at once, on top of what is
 * stored. Nothing is written for it, so there is nothing to undo when the server says no.
 */
internal class Wish(
    val chat: Long,
    val dialog: ((Dialog) -> Dialog)? = null,
    val info: ((Chat) -> Chat)? = null,
    /** Null: it is deleted. */
    val message: ((Message) -> Message?)? = null,
    val messages: Set<Long> = emptySet(),
    /** The commit that stored it. What was read before that still needs it, and what is newer knows better. */
    val stored: Long = Long.MAX_VALUE,
) {
    fun stored(at: Long) = Wish(chat, dialog, info, message, messages, at)
}

private fun List<Wish>.of(chat: Long, at: Long) = filter { it.chat == chat && at < it.stored }

internal fun Listed.with(wishes: List<Wish>): Listed = wishes.fold(this) { now, wish -> now.copy(chat = wish.info?.invoke(now.chat) ?: now.chat, dialog = wish.dialog?.invoke(now.dialog) ?: now.dialog) }

internal fun Seen<Listed?>.withWishes(wishes: List<Wish>): Listed? = value?.let { it.with(wishes.of(it.id, at)) }

@JvmName("listWithWishes")
internal fun Seen<List<Listed>>.withWishes(wishes: List<Wish>): List<Listed> {
    val chats = wishes.filter { at < it.stored && (it.dialog != null || it.info != null) }.groupBy { it.chat }
    return if (chats.isEmpty()) value else value.map { one -> chats[one.id]?.let { one.with(it) } ?: one }.sortedWith(ORDER)
}

internal fun Seen<Lines>.withWishes(chat: Long, wishes: List<Wish>): Lines {
    val mine = wishes.of(chat, at).filter { it.message != null }
    if (mine.isEmpty()) return value
    return value.copy(lines = value.lines.mapNotNull { line -> mine.fold(line as Line?) { now, wish -> if (now == null || now.message.id !in wish.messages) now else wish.message!!(now.message)?.let { now.copy(message = it) } } })
}
