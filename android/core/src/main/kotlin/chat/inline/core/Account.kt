package chat.inline.core

import chat.inline.core.data.Lines
import chat.inline.core.data.Listed
import chat.inline.core.data.OutgoingRow
import chat.inline.core.data.Store
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Engine
import chat.inline.core.engine.Link
import chat.inline.core.engine.NoAnswer
import chat.inline.core.engine.Refusal
import chat.inline.core.engine.Step
import chat.inline.protocol.GetChatHistoryInput
import chat.inline.protocol.GetChatHistoryMode
import chat.inline.protocol.GetMessagesInput
import chat.inline.protocol.GetMessagesResult
import chat.inline.protocol.GetUsersInput
import chat.inline.protocol.Method
import chat.inline.protocol.ReadMessagesInput
import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcError
import chat.inline.protocol.SendMessageInput
import chat.inline.protocol.User
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.random.Random

/** A signed-in account: what the screens show and do. */
class Account(
    private val store: Store,
    private val engine: Engine,
    /** Milliseconds since 1970. */
    private val clock: () -> Long = System::currentTimeMillis,
    private val random: Random = Random.Default,
    /** For the log. */
    private val problem: (Throwable) -> Unit = {},
) {
    val link: StateFlow<Link> get() = engine.link
    val chats: Flow<List<Listed>> = store.list()

    /** Keeps everything level with the server and sends what is waiting, until cancelled or signed out by the server. */
    suspend fun run() = coroutineScope {
        launch { deliver() }; launch { meet() }
        launch { store.outgoingChanges.collectLatest { delay(MESSAGE_COMES_BACK); settle() } }
        engine.run()
        coroutineContext.cancelChildren()
    }

    // ---- reading ----

    fun lines(chat: Long, limit: Int): Flow<Lines> = store.lines(chat, limit)
    fun chat(id: Long): Flow<Listed?> = store.chat(id)

    /** Goes up when [users] has something new to say. */
    val people: StateFlow<Int> get() = store.people
    private val strangers = MutableStateFlow(emptySet<Long>())
    /** Those the server doesn't know, such as people who deleted their account. */
    private val nobody = MutableStateFlow(emptySet<Long>())

    /** Who they are. Those that aren't here are asked for, since messages come without the people who wrote them. Someone that nobody knows has no name. */
    suspend fun users(ids: Set<Long>): Map<Long, User> {
        val gone = nobody.value; val here = store.users(ids).filterValues { it.named() }
        strangers.update { it + (ids - here.keys - gone).filter { id -> id > 0 } }
        return here + (ids - here.keys).intersect(gone).associateWith { User(id = it) }
    }

    /** Of some we only have the number, such as people who were invited and didn't come yet. */
    private fun User.named() = !(first_name.isNullOrEmpty() && last_name.isNullOrEmpty() && username.isNullOrEmpty())

    private suspend fun meet(): Unit = strangers.collect {
        while (true) {
            val some = strangers.value.take(MOST_PEOPLE).ifEmpty { break }
            stubbornly {
                engine.link.first { it == Link.Online }
                val found = engine.call(RpcCall(Method.GET_USERS, getUsers = GetUsersInput(some))).getUsers!!.users
                store.put(found); val gone = some - found.filter { it.named() }.map { it.id }.toSet()
                if (gone.isNotEmpty()) { nobody.update { it + gone }; store.people.update { it + 1 } }
            }
            strangers.update { it - some.toSet() }
        }
    }

    /**
     * Runs while someone looks at the chat. Brings its newest messages as they are now, once at the start and once after
     * each new connection: reactions made while there was none are not among the changes we could ask for. And again when
     * the chat was read anew together with the others, since then only its newest message is here.
     */
    suspend fun watch(chat: Long) {
        engine.need(chat)
        engine.link.collectLatest { link ->
            if (link != Link.Online) return@collectLatest
            stubbornly { refresh(chat) }; store.bare(chat).collect { stubbornly { refresh(chat) } }
        }
    }

    private suspend fun refresh(chat: Long) {
        val input = GetChatHistoryInput(store.peer(chat), limit = PAGE, mode = GetChatHistoryMode.HISTORY_MODE_LATEST); var wait = 500L
        while (true) {
            try {
                store.asking(chat) { asked ->
                    val page = engine.call(RpcCall(Method.GET_CHAT_HISTORY, getChatHistory = input)).getChatHistory ?: return
                    // It can have a change that is only being stored here.
                    repeat(10) { if (store.newest(asked, page, PAGE)) return; delay(50) }
                }
            } catch (refusal: Refusal) {
                if (refusal.passing) throw refusal
                // Not ours any more, and we didn't hear why. The engine finds out.
                return engine.need(chat, changed = true)
            }
            // A change is on its way here, or was missed.
            engine.need(chat, changed = true); delay(wait); wait = minOf(wait * 2, 30_000)
        }
    }

    /** Gets the messages before those in [lines] from the server. They arrive in [lines]. */
    suspend fun older(chat: Long, lines: Lines) {
        val before = lines.from ?: return
        if (before == 0L) return
        val input = GetChatHistoryInput(store.peer(chat), limit = PAGE, mode = GetChatHistoryMode.HISTORY_MODE_OLDER, before_id = before)
        repeat(3) {
            store.asking(chat) { asked ->
                val page = engine.call(RpcCall(Method.GET_CHAT_HISTORY, getChatHistory = input)).getChatHistory ?: return
                if (store.older(asked, before, page, PAGE)) return
            }
        }
    }

    suspend fun read(chat: Long, upTo: Long) {
        val result = engine.call(RpcCall(Method.READ_MESSAGES, readMessages = ReadMessagesInput(store.peer(chat), max_id = upTo)))
        engine.answered(result.readMessages?.updates.orEmpty())
    }

    // ---- sending ----

    /** On screen at once, and sent when there is a connection, also after the app was closed. It isn't lost when the caller goes away. */
    suspend fun send(chat: Long, text: String, replyTo: Long? = null) = withContext(NonCancellable) {
        // Above every message ID, so that a line's key is never both.
        val number = (1L shl 62) + random.nextLong(1L shl 62)
        store.enqueue(chat, clock() / 1000, number, SendMessageInput(store.peer(chat), text, replyTo, number, parse_markdown = true))
    }

    suspend fun retry(line: Long) = store.failed(line, false)

    /** One after the other in each chat, in the order they were written. The chats don't wait for each other. */
    private suspend fun deliver() = coroutineScope {
        val chats = HashSet<Long>()
        store.outgoingChanges.collect {
            for (chat in store.toSend()) if (chats.add(chat)) launch { store.outgoingChanges.collect { while (true) deliver(store.toSend(chat) ?: break) } }
        }
    }

    private suspend fun deliver(row: OutgoingRow) {
        var tries = 0
        while (true) {
            try {
                engine.link.first { it == Link.Online }
                // Sending the same number twice is one message, so a lost answer is no reason to hold back.
                val updates = engine.call(RpcCall(Method.SEND_MESSAGE, sendMessage = SendMessageInput.ADAPTER.decode(row.content))).sendMessage?.updates.orEmpty()
                val named = updates.filter { it.update_message_id?.random_id == row.random }
                if (named.isEmpty()) return stubbornly { store.failed(row.random, true) }
                store.store(listOf(Step(null, 0, 0, named)))
                return engine.answered(updates)
            } catch (_: ConnectionLost) { delay(1_000) } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                problem(trouble)
                val refusal = trouble as? Refusal
                // Being too fast passes for sure. Whatever else can pass may also be about this very message, and there can be others waiting. That shows after five minutes.
                if (refusal?.code != RpcError.Code.RATE_LIMIT && (++tries == TRIES || refusal?.passing == false)) return stubbornly { store.failed(row.random, true) }
                delay(maxOf(minOf(3 * maxOf(tries, 1), 30), refusal?.retryAfterSeconds ?: 0) * 1000L)
            }
        }
    }

    /**
     * A sent message comes back among the changes of its chat. If it was sent earlier and only the answer got lost, that
     * change can be behind us already, so we ask for the message itself. It can also have been deleted since.
     */
    private suspend fun settle() {
        for (row in store.named()) stubbornly {
            while (!store.asking(row.chat) { asked ->
                val found = try {
                    engine.call(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(store.peer(row.chat), listOf(row.message!!)))).getMessages!!
                } catch (refusal: Refusal) { if (refusal.passing) throw refusal else GetMessagesResult() }
                store.settle(asked, row, found)
            }) delay(1_000)
        }
    }

    /** Again until it works, or until the server says no for good. */
    private suspend fun stubbornly(work: suspend () -> Unit) {
        var wait = 2_000L
        while (true) {
            try { return work() } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                if (trouble is Refusal && !trouble.passing) return
                if (trouble !is ConnectionLost) problem(trouble)
                delay(wait); wait = minOf(wait * 2, 60_000)
            }
        }
    }

    private companion object {
        const val PAGE = 50
        const val TRIES = 15
        /** The server takes no more in one call. */
        const val MOST_PEOPLE = 50
        const val MESSAGE_COMES_BACK = 10_000L
    }
}
