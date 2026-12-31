package chat.inline.android

import androidx.compose.runtime.Immutable
import chat.inline.core.Account
import chat.inline.core.data.Listed
import chat.inline.protocol.DialogFollowMode
import chat.inline.protocol.Space
import chat.inline.protocol.User
import chat.inline.ui.Face
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import java.time.LocalDate

/** A chat as the lists show it, ready to be drawn. */
@Immutable data class ChatLine(
    val id: Long, val face: Face, val title: String, /** Who wrote the last message, where that isn't clear. */ val sender: String?, val text: String, val draft: String?, val time: String,
    val unread: Boolean, val muted: Boolean, val pinned: Boolean, val open: Boolean, val archived: Boolean, val space: Long?, val day: LocalDate, /** Something in it that mentions or answers the person is unread. */ val meant: Boolean = false, /** Every message in it counts as new. Null: that can't be chosen there. */ val following: Boolean? = null, /** Something in it couldn't be sent. */ val stuck: Boolean = false,
)

@Immutable sealed interface Item {
    data class Title(val text: String) : Item
    /** [last] of its part. */
    data class Chat(val line: ChatLine, val last: Boolean) : Item
}

@Immutable class Shown(
    val all: List<Item> = emptyList(), val open: List<Item> = emptyList(), val archived: List<Item> = emptyList(), /** Unread ones that are open. */ val count: Int = 0,
    val spaces: List<Space> = emptyList(), val space: Space? = null, val me: User? = null, /** Every chat, also of other spaces, for the search. */ val lines: List<ChatLine> = emptyList(), /** What the phone has was read. */ val ready: Boolean = false,
) {
    /** The server told us which chats there are. */
    val known get() = me != null
}

/** What the lists of the app's first screen show, put together away from it. It lives as long as the account, so that they are there at once. */
class Lists(private val account: Account, drafts: StateFlow<Map<Long, String>>, words: StateFlow<Words>, work: CoroutineScope) {
    /** The space that someone looks at. Null: all of them. */
    val space = MutableStateFlow<Long?>(null)

    private class Said(val chats: List<Listed>, val drafts: Map<Long, String>, val spaces: List<Space>, val me: User?, val words: Words, val today: LocalDate = LocalDate.MIN, val space: Long? = null, val stuck: Set<Long> = emptySet())
    private class Made(val from: Listed, val draft: String?, val stuck: Boolean, val line: ChatLine)
    private val made = HashMap<Long, Made>(); private var by: Triple<Words, LocalDate, Int>? = null

    val shown: StateFlow<Shown> = combine(combine(account.chats, drafts, account.spaces, account.self, words) { chats, drafts, spaces, me, words -> Said(chats, drafts, spaces, me, words) }, Times.today, space, account.people, account.stuck) { it, today, space, _, stuck -> Said(it.chats, it.drafts, it.spaces, it.me, it.words, today, space, stuck) }
        .conflate().map(::make).flowOn(Dispatchers.Default).stateIn(work, SharingStarted.WhileSubscribed(5_000), Shown())

    private suspend fun make(it: Said): Shown {
        val people = account.people.value; val now = Triple(it.words, it.today, people); if (by != now) { made.clear(); by = now }
        val names = it.chats.filter { chat -> chat.person == null && made[chat.id]?.takeIf { was -> was.from === chat && was.draft == it.drafts[chat.id] } == null }.mapNotNullTo(HashSet()) { chat -> chat.newest?.from_id }.let { ids -> if (ids.isEmpty()) emptyMap() else account.users(ids) }
        made.keys.retainAll(it.chats.mapTo(HashSet()) { it.id })
        val lines = it.chats.map { chat ->
            val draft = it.drafts[chat.id]; val stuck = chat.id in it.stuck; made[chat.id]?.takeIf { was -> was.from === chat && was.draft == draft }?.let { was -> if (was.stuck == stuck) was.line else was.line.copy(stuck = stuck).also { line -> made[chat.id] = Made(chat, draft, stuck, line) } } ?: line(chat, draft, names, it.words, it.today).copy(stuck = stuck).also { line -> made[chat.id] = Made(chat, draft, stuck, line) }
        }
        val space = it.spaces.find { one -> one.id == it.space }; val here = if (space == null) lines else lines.filter { line -> line.space == space.id }
        val open = here.filter { line -> line.open }
        return Shown(
            parts(here.filterNot { line -> line.archived }, it.words, it.today), open(open, it.words), here.filter { line -> line.archived }.let { all -> all.mapIndexed { i, line -> Item.Chat(line, i == all.size - 1) } },
            open.count { line -> line.unread && !line.muted }, it.spaces, space, it.me, lines, ready = true,
        )
    }

    private fun line(chat: Listed, draft: String?, names: Map<Long, User>, words: Words, today: LocalDate): ChatLine {
        val newest = chat.newest
        val sender = if (newest == null || chat.person != null || newest.service_message != null) null else if (newest.out_) words[R.string.you] else names[newest.from_id]?.let { it.first_name?.trim()?.ifEmpty { null } ?: words.name(it) }
        return ChatLine(
            chat.id, chat.face(), chat.title(words), sender, newest?.let(words::preview) ?: "", draft, if (newest == null && chat.date == 0L) "" else words.times.short(chat.date, today),
            chat.unread, chat.muted, chat.pinned, chat.open, chat.archived, chat.chat.space_id, words.times.date(chat.date), (chat.dialog.unread_mentions_count ?: 0) > 0, if (chat.person == null) chat.dialog.follow_mode == DialogFollowMode.FOLLOWING else null,
        )
    }

    companion object {
        /** The pinned ones, and then by when something happened last. */
        fun parts(all: List<ChatLine>, words: Words, today: LocalDate): List<Item> {
            fun part(it: ChatLine) = when { it.pinned -> words[R.string.pinned]; it.day >= today -> words[R.string.today]; it.day == today.minusDays(1) -> words[R.string.yesterday]; else -> words.times.part(it.day, today) }
            return group(all, ::part)
        }
        fun open(all: List<ChatLine>, words: Words): List<Item> = group(all) { if (it.pinned) words[R.string.pinned] else words[R.string.open_chats] }

        private fun group(all: List<ChatLine>, part: (ChatLine) -> String): List<Item> {
            val out = ArrayList<Item>(all.size + 8); var now: String? = null; val used = HashSet<String>()
            all.forEachIndexed { i, line ->
                val its = part(line); // The list knows its rows by their words, and none can be in it twice.
                if (its != now) { if (used.add(its)) out += Item.Title(its); now = its }
                out += Item.Chat(line, last = i == all.size - 1 || part(all[i + 1]) != its)
            }
            return out
        }
    }
}

fun Listed.title(words: Words): String = person?.let { words.name(it) } ?: chat.title.trim().takeIf { it.isNotEmpty() && chat.untitled != true } ?: words[if (chat.parent_message_id != null) R.string.reply_thread else R.string.untitled]
fun Listed.face(): Face = person?.face() ?: chat.face()
