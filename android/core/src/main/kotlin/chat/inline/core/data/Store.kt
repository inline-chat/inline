package chat.inline.core.data

import androidx.room3.withReadTransaction
import androidx.room3.withWriteTransaction
import chat.inline.core.engine.Bucket
import chat.inline.core.engine.Ledger
import chat.inline.core.engine.Positions
import chat.inline.core.engine.Step
import chat.inline.core.engine.Stored
import chat.inline.core.engine.peer
import chat.inline.protocol.Chat
import chat.inline.protocol.Dialog
import chat.inline.protocol.DialogNotificationSettings
import chat.inline.protocol.GetChatHistoryResult
import chat.inline.protocol.GetChatResult
import chat.inline.protocol.GetChatsResult
import chat.inline.protocol.GetMessagesResult
import chat.inline.protocol.InputMedia
import chat.inline.protocol.InputPeer
import chat.inline.protocol.InputPeerUser
import chat.inline.protocol.Message
import chat.inline.protocol.Space
import chat.inline.protocol.User
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.buffer
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.flow.retryWhen
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.EmptyCoroutineContext
import kotlinx.coroutines.delay

/** A chat as the lists show it. */
data class Listed(val chat: Chat, val dialog: Dialog, val newest: Message?, val person: User?) {
    val id get() = chat.id
    val archived get() = dialog.archived == true
    /** The person keeps it in their main list. */
    val open get() = dialog.open_ == true && !archived
    val pinned get() = dialog.pinned == true
    val unread get() = (dialog.unread_count ?: 0) > 0 || dialog.unread_mark == true
    val muted get() = dialog.notification_settings?.mode == DialogNotificationSettings.Mode.MODE_NONE
    /** Seconds since 1970 of the last thing that happened in it. */
    val date get() = newest?.date ?: chat.date ?: 0
}

/** The pinned ones first, in the person's own order. Then by what happened last. */
internal val ORDER: Comparator<Listed> = compareByDescending<Listed> { it.pinned }
    .thenBy(nullsLast()) { if (it.pinned) it.dialog.pinned_order else null }.thenByDescending { it.date }.thenByDescending { it.id }

/** Read from the database, with every commit up to number [at] in it. */
internal class Seen<T>(val at: Long, val value: T)

/** One message on screen. [key] stays the same from sending to sent. */
data class Line(val key: Long, val message: Message, val sending: Sending? = null)
enum class Sending { OnItsWay, Failed }

/** The newest messages of a chat, newest first. [complete]: there are no older ones, here or on the server. */
data class Lines(val lines: List<Line>, /** Every message from this one on is stored. Null: the chat has to be read first, and all there is may be the one that the list shows. */ val from: Long?, /** There are stored messages before these. */ val more: Boolean) {
    val complete get() = from == 0L && !more
}

/** Everything the app keeps. One writer at a time; after each commit [commits] says what changed. */
class Store(
    private val database: InlineDatabase,
    /** Where what the screens watch is put together. */
    private val work: CoroutineContext = EmptyCoroutineContext,
    /** For the log, and for whoever finds out that the database is [ruined]. */
    private val problem: (Throwable) -> Unit = {},
) : Ledger {
    private val tables = database.tables()
    private val writing = Mutex()
    private val commits = MutableSharedFlow<Commit>(extraBufferCapacity = 256)
    /** The number of the last commit. */
    @Volatile internal var at = 0L
        private set
    @Volatile internal var me = 0L; private set
    @Volatile private var closed = false
    private val busy = Semaphore(MOST_AT_ONCE)
    /** Another number whenever someone is new here or has changed, or nobody turns out to know them. */
    internal val people = MutableStateFlow(0)
    /** Only touched by whoever is [writing]. */
    private val asked = HashSet<Asked>()

    /** Waits for whoever still reads or writes: SQLite would take the app down with it. Who comes later is told to stop. */
    suspend fun close() = withContext(NonCancellable) {
        if (closed) return@withContext
        closed = true
        repeat(MOST_AT_ONCE) { busy.acquire() }
        database.close()
        repeat(MOST_AT_ONCE) { busy.release() }
    }

    /** Opens the database, which otherwise happens with the first thing that is read. Throws when that can't be done. */
    suspend fun check() { whileOpen { tables.account() } }

    /** Everything that touches the database goes through here. A screen can be a moment behind when the account is closed. */
    private suspend fun <T> whileOpen(work: suspend () -> T): T {
        fun stop() { if (closed) throw CancellationException("the account is closed") }
        stop()
        return busy.withPermit { stop(); work() }
    }

    private suspend fun <T> write(work: suspend Writing.() -> T): T = whileOpen {
        withContext(NonCancellable) {
            writing.withLock {
                var done: Writing? = null
                val result = database.withWriteTransaction { Writing(tables, me, asked).also { done = it }.work() }
                done!!.commit.at = ++at; commits.emit(done.commit); if (done.commit.people) people.update { it + 1 }
                result
            }
        }
    }

    // ---- for the engine ----

    override suspend fun positions(): Positions = whileOpen {
        database.withReadTransaction {
            val account = tables.account()
            me = account?.user ?: 0
            val direct = tables.direct().associate { it.person to it.id }
            if (account == null || account.understands != UNDERSTANDS) Positions(null, emptyMap(), direct, emptyList(), null)
            else Positions(account.checked, tables.positions().associate { it.bucket() to it.seq }, direct, tables.unclear().map(Bucket::Chat), account.missing)
        }
    }

    override suspend fun store(steps: List<Step>): Stored = write {
        val elsewhere = HashMap<Bucket, Long?>()
        for (step in steps) {
            val bucket = step.bucket
            if (bucket == null) { step.updates.forEach { apply(it, step.whole) }; continue }
            val stored = tables.position(bucket.kind, bucket.number)
            if (stored == null || stored < step.from) { elsewhere[bucket] = stored; continue }
            if (step.seq <= stored) continue
            step.beside?.let { put(it) }
            for (update in step.updates) if ((update.seq ?: 0) > stored) apply(update, step.whole)
            if (bucket !in gone) tables.put(PositionRow(bucket.kind, bucket.number, step.seq))
            for (one in unclear) tables.forget(one.kind, one.number)
        }
        Stored(gone, elsewhere, unclear, touched, missing)
    }

    override suspend fun replaceAccount(me: User, pages: List<GetChatsResult>, seq: Long, checked: Long) {
        this.me = me.id
        write {
            put(me)
            val chats = pages.flatMap { it.chats }; val spaces = pages.flatMap { it.spaces }.distinctBy { it.id }
            removeAllBut(chats.mapTo(HashSet()) { it.id }, spaces.mapTo(HashSet()) { it.id })
            // What isn't in these lists, such as a hidden thread, is read again when it is needed.
            val account = tables.account()
            val before = if (account?.understands == UNDERSTANDS) tables.positions().associate { it.bucket() to it.seq } else emptyMap()
            tables.forgetPositions()
            pages.forEach { page -> page.users.forEach { put(it) } }
            for (space in spaces) { put(space); tables.put(PositionRow(1, space.id, (space.seq ?: 0).toLong())) }
            val messages = pages.flatMap { it.messages }.groupBy { it.chat_id }
            for (chat in chats) {
                val at = (chat.seq ?: 0).toLong(); val stored = before[Bucket.Chat(chat.id)] ?: -1; val there = messages[chat.id].orEmpty()
                // The stored messages are still right if nothing happened in the chat since. If something did, only the newest one is known.
                if (stored < at) { begin(chat, there, first = account == null); continue }
                tables.put(PositionRow(2, chat.id, stored))
                // One that was read further while the list was on its way stays as it is.
                if (stored == at) { put(chat); there.forEach { put(it, whole = false) }; commit.chat(chat.id).all = true }
            }
            for (page in pages) { val at = page.chats.associate { it.id to (it.seq ?: 0).toLong() }; page.dialogs.forEach { put(it, at[it.chat_id] ?: 0) } }
            tables.put(PositionRow(0, 0, seq))
            tables.put(AccountRow(me.id, checked, UNDERSTANDS))
        }
    }

    override suspend fun add(page: GetChatsResult, missing: Long?) = write {
        val chats = page.chats.associateBy { it.id }; val messages = page.messages.groupBy { it.chat_id }
        page.users.forEach { put(it) }
        for (chat in page.chats) begin(chat, messages[chat.id].orEmpty())
        for (dialog in page.dialogs) chats[dialog.chat_id]?.let { put(dialog, (it.seq ?: 0).toLong()) }
        tables.missing(missing)
    }

    override suspend fun replaceChat(chat: GetChatResult, newest: Message?, justOne: Boolean) = write<Unit> {
        val now = chat.chat ?: return@write; val before = tables.chat(now.id)?.newest
        chat.user?.let { put(it) }; put(now)
        val first = chat.messages.minOfOrNull { it.id }; val from = first ?: newest?.id ?: 0
        replaceMessages(now.id, from, Long.MAX_VALUE, (chat.messages + listOfNotNull(newest)).map { it.unsure() }, whole = true); removeBefore(now.id, from, newest?.id ?: 0)
        hold(now.id) { it.with(newest = now.last_msg_id, heldFrom = if (justOne) null else first ?: 0) }
        val at = (now.seq ?: 0).toLong()
        commit.chat(now.id).all = true; commit.elsewhere += now.id to 0; restart(now.id, at)
        tables.put(PositionRow(2, now.id, at))
        chat.dialog?.let { put(it.copy(chat_id = now.id), at) }
        found(now.id, before)
    }

    override suspend fun replaceSpace(space: Space) = write { put(space); tables.put(PositionRow(1, space.id, (space.seq ?: 0).toLong())) }

    override suspend fun forget(bucket: Bucket) = write {
        // A thread goes with the chat it is in, and nothing says so when that is one we don't have.
        if (bucket is Bucket.Chat && tables.chat(bucket.id)?.parent != null) removeWithThreads(bucket.id) else forget(bucket)
        Stored(gone, emptyMap(), unclear, touched, missing)
    }

    override suspend fun checked(date: Long) = write { tables.checked(date) }

    // ---- for the rest of the core ----

    /** Runs [work], which asks the server for messages of the chat and stores them. What changes there meanwhile is noted for it. */
    internal suspend inline fun <T> asking(chat: Long, work: (Asked) -> T): T {
        val asked = Asked(chat)
        try { note(asked); return work(asked) } finally { forget(asked) }
    }
    private suspend fun note(new: Asked) = whileOpen { writing.withLock { new.restart(tables.position(2, new.chat) ?: 0); asked += new } }
    private suspend fun forget(old: Asked) = withContext(NonCancellable) { writing.withLock { asked -= old } }

    /** Stores the page before [before]. False when it doesn't fit what is here, and has to be asked for again. */
    internal suspend fun older(asked: Asked, before: Long, page: GetChatHistoryResult, most: Int): Boolean = write {
        val chat = asked.chat; if (tables.position(2, chat) == null) return@write true
        page.seq?.let { if (it < asked.from) return@write false }
        // Another page, or the chat as a whole, came first.
        if (tables.chat(chat)?.heldFrom != before) return@write true
        val first = if (page.messages.size < most) 0 else page.messages.minOf { it.id }
        page.message_acks?.users?.forEach { put(it.copy(min = true)) }
        replaceMessages(chat, first, before - 1, page.messages.with(page.message_acks), whole = true, asked)
        hold(chat) { it.with(heldFrom = first) }
        commit.chat(chat).all = true
        true
    }

    /** Stores the newest page. False when it doesn't fit what is here: it is from before that, or from after something that hasn't come yet. */
    internal suspend fun newest(asked: Asked, page: GetChatHistoryResult, most: Int): Boolean = write {
        // Not kept level: it is read whole, and has everything then.
        val chat = asked.chat; val stored = tables.position(2, chat) ?: return@write true
        if (page.seq == null || page.seq!! !in asked.from..stored) return@write false
        val first = if (page.messages.size < most) 0 else page.messages.minOf { it.id }
        page.message_acks?.users?.forEach { put(it.copy(min = true)) }
        replaceMessages(chat, first, Long.MAX_VALUE, page.messages.with(page.message_acks), whole = true, asked)
        val held = tables.chat(chat)?.heldFrom
        if (held == null || held > first) { hold(chat) { it.with(heldFrom = first) }; commit.chat(chat).all = true }
        true
    }

    /** All of them, or none. */
    internal suspend fun enqueue(chat: Long, date: Long, letters: List<Letter>) = write {
        for (letter in letters) tables.put(OutgoingRow(letter.input.random_id!!, tables.nextPlace(), chat, date, null, false, letter.bytes()))
        commit.chat(chat).outgoing = true
    }

    /** The chats with something to send, and the next message in one. */
    internal suspend fun toSend(): List<Long> = whileOpen { tables.toSend() }
    internal val waiting: Flow<Boolean> get() = outgoingChanges.map { toSend().isNotEmpty() }.again().distinctUntilChanged()
    internal val stuck: Flow<Set<Long>> get() = outgoingChanges.map { whileOpen { tables.stuck() }.toSet() }.again().distinctUntilChanged()
    /** Null too while its file isn't on the server yet. Those that are shown as one go out together, or others would come between them. */
    internal suspend fun toSend(chat: Long): OutgoingRow? {
        val rows = whileOpen { tables.waiting(chat) }; val first = rows.firstOrNull() ?: return null; val group = first.letter().input.grouped_id
        return first.takeIf { if (group == null) it.letter().ready else rows.map { it.letter() }.filter { it.input.grouped_id == group }.all { it.ready } }
    }

    /** Those that go on together and still wait, in their order. */
    internal suspend fun batch(chat: Long, batch: Long): List<OutgoingRow> = whileOpen { tables.waiting(chat) }.filter { it.letter().onward?.batch == batch }
    /** The server is about to be asked for these, and their copies come after this message. Null: it said no, so there are none. */
    internal suspend fun asked(rows: List<OutgoingRow>, after: Long?) = write {
        for (row in rows) tables.sending(row.random)?.takeIf { it.message == null }?.let { now -> now.letter().let { letter -> letter.onward?.let { tables.put(now.with(Letter(letter.input, letter.file, Onward(it.from, it.copy, it.batch, after)))) } } }
    }

    /** Those whose file isn't on the server yet, in the order they were written. */
    internal suspend fun toUpload(): List<OutgoingRow> = whileOpen { tables.waiting() }.filter { !it.letter().ready }

    /** The server has the file, and [media] is how a message names it. */
    internal suspend fun uploaded(random: Long, media: InputMedia) = write {
        tables.sending(random)?.let { tables.put(it.with(it.letter().with(media))); commit.chat(it.chat).outgoing = true }
    }

    /** What came to nothing long ago in a chat that isn't here any more, where nobody can get to it. */
    internal suspend fun abandon(before: Long) = write { tables.abandon(before) }

    /** The numbers of all that isn't here as the server's own yet. */
    internal suspend fun outgoing(): Set<Long> = whileOpen { tables.outgoing() }.toSet()

    /** Nobody threw it away, and it isn't sent. */
    internal suspend fun waits(random: Long): Boolean = whileOpen { tables.sending(random) }?.let { it.message == null && !it.failed } == true

    /** Tried in vain, or to be tried again as the newest one. Not if it was sent meanwhile. */
    internal suspend fun failed(random: Long, failed: Boolean) = write {
        val row = tables.sending(random) ?: return@write
        if (row.message != null) return@write
        tables.put(OutgoingRow(random, if (failed) row.place else tables.nextPlace(), row.chat, row.date, null, failed, row.content)); commit.chat(row.chat).outgoing = true
    }

    /** Not if it was sent meanwhile. */
    internal suspend fun discard(random: Long) = write { tables.sending(random)?.takeIf { it.message == null }?.let { tables.removeOutgoing(random); commit.chat(it.chat).outgoing = true } }

    /** How the server wants to hear of a chat: a direct one by the person in it, or our other devices don't find it by what it tells them. */
    internal suspend fun peer(chat: Long): InputPeer = whileOpen { tables.chat(chat) }?.person?.let { InputPeer(user = InputPeerUser(it)) } ?: Bucket.Chat(chat).peer()

    internal suspend fun named(): List<OutgoingRow> = whileOpen { tables.named() }

    /** What became of a message that the server gave an ID: it is gone if it isn't among [found]. False when that doesn't fit what is here. */
    internal suspend fun settle(asked: Asked, row: OutgoingRow, found: GetMessagesResult): Boolean = write {
        found.seq?.let { if (it < asked.from) return@write false }
        val message = found.messages.with(found.message_acks).find { it.id == row.message }
        if (message != null) { put(message, whole = true); again(asked) } else { tables.removeOutgoing(row.random); commit.chat(row.chat).outgoing = true }
        true
    }

    /** Those of the chat, the newest first, of which nobody said yet who has seen to them. Whenever more of the chat was read and there are any. */
    internal fun unsure(chat: Long, most: Int): Flow<List<Long>> = changes { chat(chat).all = true }.filter { it.chats[chat]?.all == true }.conflate()
        .map { whileOpen { tables.chat(chat)?.heldFrom?.let { tables.marked(chat, it, UNSURE_MARK, most) } }.orEmpty() }.filter { it.isNotEmpty() }

    /** The same messages again, as they are now. False when that doesn't fit what is here. */
    internal suspend fun renew(asked: Asked, found: GetMessagesResult): Boolean = write {
        found.seq?.let { if (it < asked.from) return@write false }
        for (message in found.messages.with(found.message_acks)) if (tables.message(asked.chat, message.id) != null) put(message, whole = true, current = true)
        again(asked); true
    }

    /** Says that there may be something to send: now, and after every change to what is on its way. */
    internal val outgoingChanges: Flow<Unit> = changes { chat(0).outgoing = true }.filter { c -> c.chats.values.any { it.outgoing } }.map { }.conflate()

    // ---- for the screens ----

    /** When the database can't be read, such as on a full phone, a screen keeps what it shows and gets the rest once it can. */
    private fun <T> Flow<T>.again(): Flow<T> = retryWhen { trouble, times -> if (trouble is CancellationException) false else { problem(trouble); delay(minOf(1_000 * (times + 1), 30_000)); true } }

    /** What changes, and before that a commit that says everything did. */
    private fun changes(all: Commit.() -> Unit) = commits.onSubscription { emit(Commit().also { it.at = at; it.all() }) }

    /** Every chat that the server's list names. The screens pick theirs. After a change only the chats that it is about are read again. */
    internal fun list(): Flow<Seen<List<Listed>>> = flow {
        val all = HashMap<Long, Pair<ListedRow, Listed>>(); var upTo = -1L
        changes { lists = true }.filter { it.lists || it.listed.isNotEmpty() }.collect { commit ->
            // It was there already when all of them were read the last time.
            if (commit.at <= upTo) return@collect
            // Most rows are what they were the last time.
            fun keep(row: ListedRow) { if (all[row.id]?.first?.same(row) != true) all[row.id] = row to row.decode() }
            if (commit.lists) { upTo = maxOf(at, commit.at); val rows = whileOpen { tables.list() }; all.keys.retainAll(rows.mapTo(HashSet()) { it.id }); rows.forEach(::keep) }
            else for (id in commit.listed) whileOpen { tables.one(id) }.let { if (it?.listed == true) keep(it) else all -= id }
            emit(Seen(maxOf(commit.at, upTo), all.values.map { it.second }.sortedWith(ORDER)))
        }
    }.again().flowOn(work).conflate()

    /** One chat as in the lists, also if it isn't there. Null while it isn't known. */
    internal fun chat(id: Long): Flow<Seen<Listed?>> = changes { lists = true }.filter { it.lists || id in it.listed }.map { commit -> Seen(commit.at, whileOpen { tables.one(id) }?.decode()) }.again().flowOn(work).conflate()

    val spaces: Flow<List<Space>> = changes { lists = true }.filter { it.lists }.conflate().map { whileOpen { tables.allSpaces() }.map { Space.ADAPTER.decode(it.content) } }.again().distinctUntilChanged().flowOn(work)
    /** Whose account this is. */
    val self: Flow<User?> = changes { lists = true }.filter { it.lists }.conflate().map { whileOpen { tables.account()?.let { tables.user(it.user) } }?.let(User.ADAPTER::decode) }.again().distinctUntilChanged().flowOn(work)

    /** The chat with someone, if it is here. */
    internal suspend fun direct(person: Long): Long? = whileOpen { tables.direct(person) }
    /** From which message on all of them are here, and how many there are from [message] on. */
    internal suspend fun heldFrom(chat: Long): Long? = whileOpen { tables.chat(chat)?.heldFrom }
    internal suspend fun count(chat: Long, message: Long): Int = whileOpen { tables.count(chat, message) }
    internal suspend fun has(chat: Long, message: Long): Boolean = whileOpen { tables.message(chat, message) != null }

    /** Of messages that aren't kept or not kept level: something happened to these. See [Commit.elsewhere]. */
    internal val elsewhere: Flow<Set<Pair<Long, Long>>> = commits.filter { it.elsewhere.isNotEmpty() }.map { it.elsewhere }

    /** See [Commit.fresh]. Whoever takes these may take their time: nobody waits for them. */
    internal val fresh: Flow<List<Message>> = commits.filter { it.fresh.isNotEmpty() }.map { it.fresh.toList() }.buffer(Channel.UNLIMITED)
    /** Messages that went, by chat. */
    internal val removed: Flow<Map<Long, Set<Long>>> = commits.map { it.chats.mapValues { (_, change) -> change.messages.filterValues { line -> line == null }.keys.toSet() }.filterValues { ids -> ids.isNotEmpty() } }.filter { it.isNotEmpty() }.buffer(Channel.UNLIMITED)

    internal suspend fun messages(chat: Long, ids: Set<Long>): Map<Long, Message> = whileOpen { tables.messages(chat, ids) }.associate { it.id to Message.ADAPTER.decode(it.content) }

    internal suspend fun put(users: List<User>) = write { users.forEach { put(it) } }
    suspend fun users(ids: Set<Long>): Map<Long, User> = whileOpen { tables.users(ids) }.associate { it.id to User.ADAPTER.decode(it.content) }

    /** Says so whenever the message that the list shows is all there is of the chat. */
    internal fun bare(chat: Long): Flow<Unit> = changes { chat(chat).all = true }.filter { chat in it.chats }.conflate()
        .filter { whileOpen { tables.position(2, chat) != null && tables.chat(chat)?.heldFrom == null } }.map { }

    /** The newest [limit] messages, again after each change. A change to a few messages is merged in and not read back. */
    internal fun lines(chat: Long, limit: Int): Flow<Seen<Lines>> = flow {
        var now: Lines? = null; var outgoing = emptyList<Line>()
        changes { chat(chat).all = true }.filter { chat in it.chats }.collect { commit ->
            val change = commit.chats.getValue(chat)
            val merged = if (change.all || change.outgoing) null else now?.merge(change.messages, limit)
            if (merged != null) now = merged
            // What was on its way and what is stored belong together: a message moves from one to the other.
            else whileOpen { database.withReadTransaction { now = read(chat, limit); outgoing = tables.outgoing(chat).map { it.line(me) } } }
            emit(Seen(commit.at, now!!.copy(lines = outgoing + now!!.lines)))
        }
    }.again().flowOn(work)

    private suspend fun read(chat: Long, limit: Int): Lines {
        val row = tables.chat(chat)
        val rows = tables.messages(chat, row?.heldFrom ?: row?.newest ?: Long.MAX_VALUE, limit + 1)
        return Lines(rows.take(limit).map { Line(it.random ?: it.id, Message.ADAPTER.decode(it.content)) }, row?.heldFrom, rows.size > limit)
    }
}

private fun ListedRow.same(other: ListedRow) = chat.contentEquals(other.chat) && dialog.contentEquals(other.dialog) && newest.contentEquals(other.newest) && person.contentEquals(other.person)
private fun ListedRow.decode() = Listed(Chat.ADAPTER.decode(chat), Dialog.ADAPTER.decode(dialog), newest?.let(Message.ADAPTER::decode), person?.let(User.ADAPTER::decode))

private const val MOST_AT_ONCE = 64

/** Null when it can't be told from the change alone what the lines are now. */
private fun Lines.merge(changes: Map<Long, Line?>, limit: Int): Lines? {
    if (from == null) return null
    val out = ArrayList(lines); var more = more
    for ((id, line) in changes) {
        val at = out.binarySearchBy(-id) { -it.message.id }
        when {
            at >= 0 && line != null -> out[at] = line
            at >= 0 -> if (more) return null else out.removeAt(at)
            line != null && id >= from && (-at - 1 < out.size || !more) -> out.add(-at - 1, line)
        }
    }
    while (out.size > limit) { out.removeAt(out.size - 1); more = true }
    return copy(lines = out, more = more)
}

/**
 * What is on the disk isn't a database of ours, or not any more: it is damaged, or another version of the app made it.
 * That doesn't pass by itself. A full disk does, and so does one that can't be reached.
 */
fun Throwable.ruined(): Boolean = generateSequence(this) { it.cause }.take(5).any { one ->
    val says = one.message.orEmpty(); val code = Regex("Error code: (\\d+)").find(says)?.groupValues?.get(1)?.toIntOrNull()?.and(0xFF)
    code == DAMAGED || code == NO_DATABASE || one is IllegalStateException && ("verify the data integrity" in says || "A migration from" in says)
}
private const val DAMAGED = 11
private const val NO_DATABASE = 26
