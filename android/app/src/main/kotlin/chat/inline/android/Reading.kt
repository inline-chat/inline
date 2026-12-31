package chat.inline.android

import chat.inline.core.Account
import chat.inline.core.data.Lines
import chat.inline.core.data.acks
import chat.inline.protocol.Message
import chat.inline.protocol.User
import chat.inline.timeline.Picture
import chat.inline.timeline.Row
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/** The messages of a chat as they are read for its screen. [about]: the message that the thread is about. */
internal class Page(val lines: Lines, val rows: List<Row>, private val about: Message?) {
    private val named by lazy { lines.lines.associateBy { it.key } }
    private val numbered by lazy { lines.lines.associateBy { it.message.id } }
    fun message(key: Long): Message? = named[key]?.message ?: about?.takeIf { key == Rows.ABOUT }
    /** Of several that stand as one, the one that has the words. */
    fun message(row: Row): Message? = (if (row.id > 0) numbered[row.id]?.message else null) ?: message(row.key)
    /** Everything in them that is a file, or will be. */
    val things: List<Thing> by lazy { (lines.lines.mapNotNull { it.message.thing(it.key) } + listOfNotNull(about?.thing(Rows.ABOUT))) }
    /** All photos and videos, the oldest first, as someone goes through them. */
    val pictures: List<Picture> by lazy { rows.asReversed().flatMap { row -> row.pictures + row.pieces.mapNotNull { it.picture } }.filterNot { it.sticker } }
}

/** The messages that a row stands for. */
internal fun Row.keys(): List<Long> = (listOf(key) + pictures.map { it.key } + files.map { it.key }).distinct()

internal class Reading(private val account: Account, private val chat: Long) {
    private val names = HashMap<Long, User>(); private var people = -1

    /** [read]: what comes after it is new. [open]: what someone opened or closed by hand. */
    fun pages(limit: Int, words: Words, read: Long?, open: Flow<Map<Long, Map<Int, Boolean>>>): Flow<Page> {
        val rows = Rows(words)
        return combine(combine(account.lines(chat, limit), account.people, Times.today, ::Triple), open, ::Pair).conflate().map { (all, open) ->
            val (lines, now, today) = all
            if (now != people) { names.clear(); people = now }
            val listed = account.chat(chat).filterNotNull().first(); val me = account.self.filterNotNull().first().id; val direct = listed.person != null; val messages = lines.lines.map { it.message }
            val here = messages.associateBy { it.id }; val answered = messages.mapNotNullTo(HashSet()) { it.reply_to_msg_id }
            val quotes = answered.mapNotNull { here[it] }.associateBy<Message, Long, Message?>({ it.id }, { it }) + (answered - here.keys).let { if (it.isEmpty()) emptyMap() else account.quoted(chat, it) }
            val about = listed.chat.parent_message_id?.let { id -> listed.chat.parent_chat_id?.let { account.quoted(it, setOf(id))[id] } }
            val who = HashSet<Long>()
            for (message in messages + listOfNotNull(about)) {
                who += message.from_id; message.reactions?.reactions?.forEach { who += it.user_id }; message.acks.forEach { who += it.user_id }; message.replies?.recent_replier_user_ids?.let { who += it }
                message.fwd_from?.let { who += it.from_id }; message.attachments?.attachments?.forEach { one -> one.external_task?.let { who += it.assigned_user_id } }
            }
            quotes.values.forEach { if (it != null) who += it.from_id }; who -= 0L
            if (names.keys.containsAll(who).not()) names += account.users(who - names.keys)
            val all = rows.of(lines, Around(me, direct, HashMap(names), quotes, read, about, today, open))
            Page(lines, if (lines.from == null) all.map { it.copy(early = true) } else all, about)
        }
    }
}
