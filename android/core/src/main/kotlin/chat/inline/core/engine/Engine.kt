package chat.inline.core.engine

import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcError
import chat.inline.protocol.RpcResult
import chat.inline.protocol.Update
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Connection and sync: one [Connection] and [Sync] on top of it, on one thread. It decides what to ask the server and in which
 * order, and never stores anything: what must be kept goes to a [Ledger], which commits it together with the position it belongs to.
 */
class Engine(
    private val connection: Connection,
    private val ledger: Ledger,
    /** For the log: something the server said that we can't use, or that we couldn't store. */
    private val problem: (Throwable) -> Unit = {},
    private val thread: CoroutineDispatcher = Dispatchers.Default.limitedParallelism(1),
) {
    val link: StateFlow<Link> get() = connection.link
    val stranger: StateFlow<Boolean> get() = connection.stranger

    private val _passing = MutableSharedFlow<Update>(extraBufferCapacity = 64, onBufferOverflow = BufferOverflow.DROP_OLDEST)
    /** What is true only for a moment and never stored: who is typing, and who is here. And what the screens need to hear at once, although it is kept as well or can be asked for: what an agent does, what is pinned, which messages are meant for the person, who reacted, how the person set things, and what came of a button. */
    val passing: SharedFlow<Update> = _passing.asSharedFlow()

    /** Works until it is cancelled, or until the server ends the session ([Link.Refused]). */
    suspend fun run() = withContext(thread) {
        coroutineScope {
            val sync = Sync(ledger, connection::callInTurn, problem, this) { missed ->
                // Read later than it was said. What agents do and what is unread is asked for by itself, and an old word on it would only be wrong.
                for (update in missed) if (update.message_action_answered != null) _passing.tryEmit(update)
                missed.filter { it.pinned_messages != null }.associateBy { it.pinned_messages!!.peer_id }.values.forEach { _passing.tryEmit(it) }
            }
            var again: Job? = null
            launch {
                for (event in connection.events) try {
                    when (event) {
                        Connection.Event.Opened -> sync.opened()
                        is Connection.Event.Pushed -> {
                            val (passing, changes) = event.updates.partition { it.update_compose_action != null || it.update_user_status != null }
                            for (update in event.updates) if (update.update_compose_action != null || update.update_user_status != null || update.agent_session_state != null || update.pinned_messages != null || update.message_action_answered != null || update.unread_activity != null || update.update_reaction != null || update.update_user_settings != null) _passing.tryEmit(update)
                            if (changes.isNotEmpty()) sync.pushed(changes)
                        }
                        is Connection.Event.Needed -> sync.need(event.chat, event.changed)
                        is Connection.Event.Turn -> event.came.complete(Unit)
                        is Connection.Event.Settle -> sync.settle(event.bucket, event.look, event.came)
                    }
                } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                    // Such as a full disk. What wasn't stored has not moved a position, so starting over finds it again.
                    problem(trouble)
                    if (again?.isActive != true) again = this@coroutineScope.launch { delay(START_OVER_AFTER); connection.events.send(Connection.Event.Opened) }
                }
            }
            connection.run()
            coroutineContext.cancelChildren()
        }
    }

    /** Asks the server and waits for the answer. With [again], a call whose connection ended is asked again on the next one. */
    suspend fun call(call: RpcCall, again: Boolean = true): RpcResult = connection.call(call, again)

    /** Updates that came inside the answer to a call of ours. The server doesn't push those to us as well. */
    fun answered(updates: List<Update>) { if (updates.isNotEmpty()) connection.events.trySend(Connection.Event.Pushed(updates)) }

    /** The same, and returns once they were handled. */
    suspend fun stored(updates: List<Update>) { answered(updates); CompletableDeferred<Unit>().also { connection.events.send(Connection.Event.Turn(it)) }.await() }

    /**
     * The same for a change in this bucket, and returns once it is stored. An answer that doesn't say under which number
     * the change is can be older than one that was pushed meanwhile. So that isn't used: the bucket itself has it in order.
     */
    suspend fun changed(bucket: Bucket, updates: List<Update>) {
        val numbered = updates.isNotEmpty() && updates.all { (it.seq ?: 0) > 0 }; if (numbered) answered(updates)
        CompletableDeferred<Unit>().also { connection.events.send(Connection.Event.Settle(bucket, look = !numbered, it)) }.await()
    }

    /** Someone wants this chat: reads it if it isn't kept level yet, such as one opened from a link. With [changed], also what is new in it: something happened there that we didn't hear of. */
    fun need(chat: Long, changed: Boolean = false) { connection.events.trySend(Connection.Event.Needed(chat, changed)) }

    /** Asks for a sign of life now. The phone was asleep, and a connection can have ended meanwhile without anyone saying so. */
    fun check() = connection.check()
    suspend fun checked() = connection.checked()

    private companion object { const val START_OVER_AFTER = 30_000L }
}

enum class Link {
    /** No network, or the app is in the background. */
    Waiting,
    Connecting,
    Online,

    /** The server ended this session. Only signing in again helps. */
    Refused,
}

/** What the phone tells the engine. [network] is the current network's own number, or null without one. */
data class Conditions(val network: Long?, val visible: Boolean, /** Nobody looks at the app, but something is to be sent or brought. */ val busy: Boolean = false, /** Nobody looks at the app, and nothing else would say when something comes. */ val staying: Boolean = false) {
    val wanted get() = visible || busy || staying
    /** Someone waits for what the connection brings. */
    val hurry get() = visible || busy
}

/** A call that came to nothing. */
sealed class CallFailed(message: String) : Exception(message)

/** The server's no. */
class Refusal(val code: RpcError.Code, message: String, val retryAfterSeconds: Int, /** As on the web. It says something also when the server has a reason that this version doesn't know. */ val number: Int = 0) : CallFailed(message) {
    /** The same call can work later. */
    val passing get() = code == RpcError.Code.RATE_LIMIT || code == RpcError.Code.INTERNAL_ERROR || code == RpcError.Code.UNKNOWN && (number !in 400..499 || number == 408 || number == 429)
}

/** The connection ended before the answer came. The server may have done what was asked. */
class ConnectionLost : CallFailed("connection lost")

/** The connection is fine, but the answer took too long. The server may have done what was asked. */
class NoAnswer : CallFailed("no answer")
