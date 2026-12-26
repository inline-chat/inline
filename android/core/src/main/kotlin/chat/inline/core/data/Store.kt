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
import chat.inline.protocol.GetChatHistoryResult
import chat.inline.protocol.GetChatResult
import chat.inline.protocol.GetChatsResult
import chat.inline.protocol.InputPeer
import chat.inline.protocol.InputPeerUser
import chat.inline.protocol.Message
import chat.inline.protocol.SendMessageInput
import chat.inline.protocol.Space
import chat.inline.protocol.User
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onSubscription
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlin.coroutines.CoroutineContext
import kotlin.coroutines.EmptyCoroutineContext

/** One line of the chat list. */
data class Listed(val chat: Chat, val dialog: Dialog, val newest: Message?, val person: User?)

/** One message on screen. [key] stays the same from sending to sent. */
data class Line(val key: Long, val message: Message, val sending: Sending? = null)
enum class Sending { OnItsWay, Failed }

/** The newest messages of a chat, newest first. [complete]: there are no older ones, here or on the server. */
data class Lines(val lines: List<Line>, /** Every message from this one on is stored. Null: the chat has to be read first. */ val from: Long?, /** There are stored messages before these. */ val more: Boolean) {
    val complete get() = from == 0L && !more
}

/** Everything the app keeps. One writer at a time; after each commit [commits] says what changed. */
class Store(
    private val database: InlineDatabase,
    /** Where what the screens watch is put together. */
    private val work: CoroutineContext = EmptyCoroutineContext,
) : Ledger {
    private val tables = database.tables()
    private val writing = Mutex()
    private val commits = MutableSharedFlow<Commit>(extraBufferCapacity = 256)
    @Volatile private var me = 0L
    @Volatile private var closed = false
    private val busy = Semaphore(MOST_AT_ONCE)

    /** Waits for whoever still reads or writes: SQLite would take the app down with it. Who comes later is told to stop. */
    suspend fun close() = withContext(NonCancellable) {
        if (closed) return@withContext
        closed = true
        repeat(MOST_AT_ONCE) { busy.acquire() }
        database.close()
        repeat(MOST_AT_ONCE) { busy.release() }
    }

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
                val result = database.withWriteTransaction { Writing(tables, me).also { done = it }.work() }
                commits.emit(done!!.commit)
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
            if (account == null || account.understands != UNDERSTANDS) Positions(null, emptyMap(), direct, emptyList(), emptyList())
            else Positions(account.checked, tables.positions().associate { it.bucket() to it.seq }, direct, tables.unclear().map(Bucket::Chat), tables.coming().map(Bucket::Chat))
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
            for (chat in unclear) tables.forget(chat.kind, chat.number)
        }
        Stored(gone, elsewhere, unclear, coming)
    }

    override suspend fun replaceAccount(me: User, pages: List<GetChatsResult>, seq: Long, checked: Long, heardOf: Collection<Long>) {
        this.me = me.id
        write {
            put(me)
            val chats = pages.flatMap { it.chats }; val spaces = pages.flatMap { it.spaces }.distinctBy { it.id }
            val listed = chats.mapTo(HashSet()) { it.id }
            removeAllBut(listed, spaces.mapTo(HashSet()) { it.id })
            for (chat in heardOf) if (chat !in listed) tables.put(ComingRow(chat))
            // What isn't in these lists, such as a hidden thread, is read again when it is needed.
            val before = if (tables.account()?.understands == UNDERSTANDS) tables.positions().associate { it.bucket() to it.seq } else emptyMap()
            tables.forgetPositions()
            pages.forEach { page -> page.users.forEach { put(it) } }
            for (space in spaces) { put(space); tables.put(PositionRow(1, space.id, (space.seq ?: 0).toLong())) }
            val messages = pages.flatMap { it.messages }.groupBy { it.chat_id }
            for (chat in chats) {
                val at = (chat.seq ?: 0).toLong(); val stored = before[Bucket.Chat(chat.id)] ?: -1; val newest = chat.last_msg_id
                // One that was read further while the list was on its way stays as it is.
                tables.put(PositionRow(2, chat.id, maxOf(at, stored)))
                if (stored > at) continue
                put(chat)
                // The stored messages are still right if nothing happened in the chat since. If something did, only the newest one is known.
                if (stored < at) {
                    val there = messages[chat.id].orEmpty()
                    replaceMessages(chat.id, newest ?: 0, Long.MAX_VALUE, there, whole = false)
                    hold(chat.id) { it.with(newest = newest, heldFrom = if (newest == null) 0 else newest.takeIf { there.any { m -> m.id == newest } }) }
                } else messages[chat.id]?.forEach { put(it, whole = false) }
                commit.chat(chat.id).all = true
            }
            for (page in pages) { val at = page.chats.associate { it.id to (it.seq ?: 0).toLong() }; page.dialogs.forEach { put(it, at[it.chat_id] ?: 0) } }
            tables.put(PositionRow(0, 0, seq))
            tables.put(AccountRow(me.id, checked, UNDERSTANDS))
        }
    }

    override suspend fun replaceChat(chat: GetChatResult, threads: Collection<Long>) = write<Unit> {
        val now = chat.chat ?: return@write
        chat.user?.let { put(it) }; put(now)
        val first = chat.messages.minOfOrNull { it.id }
        replaceMessages(now.id, first ?: 0, Long.MAX_VALUE, chat.messages, whole = true)
        hold(now.id) { it.with(newest = now.last_msg_id, heldFrom = if (now.last_msg_id == null) 0 else first) }
        commit.chat(now.id).all = true
        val at = (now.seq ?: 0).toLong()
        tables.put(PositionRow(2, now.id, at)); tables.came(now.id)
        chat.dialog?.let { put(it.copy(chat_id = now.id), at) }
        threads.forEach { expect(it) }
    }

    override suspend fun replaceSpace(space: Space) = write { put(space); tables.put(PositionRow(1, space.id, (space.seq ?: 0).toLong())) }

    override suspend fun forget(bucket: Bucket) = write {
        // A thread goes with the chat it is in, and nothing says so when that is one we don't have.
        if (bucket is Bucket.Chat && tables.chat(bucket.id)?.parent != null) removeChat(bucket.id) else forget(bucket)
    }

    override suspend fun checked(date: Long) = write { tables.checked(date) }

    // ---- for the rest of the core ----

    /**
     * Stores the page before [before]. False when the chat has moved on since the server read the page: something in it
     * may be out of date already, so it has to be asked for again.
     */
    internal suspend fun older(chat: Long, before: Long, page: GetChatHistoryResult, asked: Int): Boolean = write {
        val stored = tables.position(2, chat) ?: return@write true
        page.seq?.let { if (it < stored) return@write false }
        // Another page, or the chat as a whole, came first.
        if (tables.chat(chat)?.heldFrom != before) return@write true
        val first = if (page.messages.size < asked) 0 else page.messages.minOf { it.id }
        replaceMessages(chat, first, before - 1, page.messages, whole = true)
        hold(chat) { it.with(heldFrom = first) }
        commit.chat(chat).all = true
        true
    }

    /** Stores the newest page as it is now. False when the chat was somewhere else, here, than when the server read the page. */
    internal suspend fun newest(chat: Long, page: GetChatHistoryResult, asked: Int): Boolean = write {
        // Not kept level: it is read whole, and has everything then.
        val stored = tables.position(2, chat) ?: return@write true
        if (page.seq != stored) return@write false
        val first = if (page.messages.size < asked) 0 else page.messages.minOf { it.id }
        replaceMessages(chat, first, Long.MAX_VALUE, page.messages, whole = true)
        val held = tables.chat(chat)?.heldFrom
        if (held == null || held > first) { hold(chat) { it.with(heldFrom = first) }; commit.chat(chat).all = true }
        true
    }

    internal suspend fun enqueue(chat: Long, date: Long, random: Long, input: SendMessageInput) = write {
        tables.put(OutgoingRow(random, tables.nextPlace(), chat, date, null, false, input.encode())); commit.chat(chat).outgoing = true
    }

    /** The chats with something to send, and the next message in one. */
    internal suspend fun toSend(): List<Long> = whileOpen { tables.toSend() }
    internal suspend fun toSend(chat: Long): OutgoingRow? = whileOpen { tables.toSend(chat) }

    /** Tried in vain, or to be tried again as the newest one. Not if it was sent meanwhile. */
    internal suspend fun failed(random: Long, failed: Boolean) = write {
        val row = tables.sending(random) ?: return@write
        if (row.message != null) return@write
        tables.put(OutgoingRow(random, if (failed) row.place else tables.nextPlace(), row.chat, row.date, null, failed, row.content)); commit.chat(row.chat).outgoing = true
    }

    /** How the server wants to hear of a chat: a direct one by the person in it, or our other devices don't find it by what it tells them. */
    internal suspend fun peer(chat: Long): InputPeer = whileOpen { tables.chat(chat) }?.person?.let { InputPeer(user = InputPeerUser(it)) } ?: Bucket.Chat(chat).peer()

    internal suspend fun named(): List<OutgoingRow> = whileOpen { tables.named() }

    /** What became of a message that the server gave an ID: null if it is gone. */
    internal suspend fun settle(row: OutgoingRow, message: Message?) = write {
        if (message != null) put(message, whole = true) else { tables.removeOutgoing(row.random); commit.chat(row.chat).outgoing = true }
    }

    /** Says that there may be something to send: now, and after every change to what is on its way. */
    internal val outgoingChanges: Flow<Unit> = commits.onSubscription { emit(Commit().also { it.chat(0).outgoing = true }) }.filter { c -> c.chats.values.any { it.outgoing } }.map { }.conflate()

    // ---- for the screens ----

    private fun lists(): Flow<Commit> = commits.onSubscription { emit(Commit().also { it.list = true }) }.filter { it.list }.conflate()

    fun list(): Flow<List<Listed>> = flow {
        // Most rows are what they were the last time.
        var before = emptyMap<Long, Pair<ListedRow, Listed>>()
        lists().collect {
            val now = whileOpen { tables.list() }.map { row -> before[row.id]?.takeIf { it.first.same(row) } ?: (row to row.decode()) }
            before = now.associateBy { it.first.id }
            emit(now.map { it.second })
        }
    }.distinctUntilChanged().flowOn(work)

    /** One chat as in the list, also if it isn't there. Null while it isn't known. */
    fun chat(id: Long): Flow<Listed?> = lists().map { whileOpen { tables.one(id) }?.decode() }.distinctUntilChanged().flowOn(work)

    suspend fun users(ids: Set<Long>): Map<Long, User> = whileOpen { tables.users(ids) }.associate { it.id to User.ADAPTER.decode(it.content) }

    /** The newest [limit] messages, again after each change. A change to a few messages is merged in and not read back. */
    fun lines(chat: Long, limit: Int): Flow<Lines> = flow {
        var now: Lines? = null; var outgoing = emptyList<Line>()
        commits.onSubscription { emit(Commit().also { it.chat(chat).all = true }) }.filter { chat in it.chats }.collect { commit ->
            val change = commit.chats.getValue(chat)
            val merged = if (change.all || change.outgoing) null else now?.merge(change.messages, limit)
            if (merged != null) now = merged
            // What was on its way and what is stored belong together: a message moves from one to the other.
            else whileOpen { database.withReadTransaction { now = read(chat, limit); outgoing = tables.outgoing(chat).map { it.line(me) } } }
            emit(now!!.copy(lines = outgoing + now!!.lines))
        }
    }.distinctUntilChanged().flowOn(work)

    private suspend fun read(chat: Long, limit: Int): Lines {
        val row = tables.chat(chat)
        val rows = tables.messages(chat, row?.heldFrom ?: Long.MAX_VALUE, limit + 1)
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

private fun OutgoingRow.line(me: Long): Line {
    val input = SendMessageInput.ADAPTER.decode(content)
    val message = Message(id = 0, from_id = me, chat_id = chat, message = input.message, out_ = true, date = date, reply_to_msg_id = input.reply_to_msg_id)
    return Line(random, message, if (failed) Sending.Failed else Sending.OnItsWay)
}
