package chat.inline.core.engine

import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcError
import chat.inline.protocol.RpcResult
import chat.inline.protocol.Update
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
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

    /** Works until it is cancelled, or until the server ends the session ([Link.Refused]). */
    suspend fun run() = withContext(thread) {
        coroutineScope {
            val sync = Sync(ledger, connection::callInTurn, problem, this)
            var again: Job? = null
            launch {
                for (event in connection.events) try {
                    when (event) {
                        Connection.Event.Opened -> sync.opened()
                        is Connection.Event.Pushed -> sync.pushed(event.updates)
                        is Connection.Event.Needed -> sync.need(event.chat, event.changed)
                        is Connection.Event.Turn -> event.came.complete(Unit)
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

    /** Someone wants this chat: reads it if it isn't kept level yet, such as one opened from a link. With [changed], also what is new in it: something happened there that we didn't hear of. */
    fun need(chat: Long, changed: Boolean = false) { connection.events.trySend(Connection.Event.Needed(chat, changed)) }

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
data class Conditions(val network: Long?, val visible: Boolean)

/** A call that came to nothing. */
sealed class CallFailed(message: String) : Exception(message)

/** The server's no. */
class Refusal(val code: RpcError.Code, message: String, val retryAfterSeconds: Int) : CallFailed(message) {
    /** The same call can work later. */
    val passing get() = code == RpcError.Code.RATE_LIMIT || code == RpcError.Code.INTERNAL_ERROR || code == RpcError.Code.UNKNOWN
}

/** The connection ended before the answer came. The server may have done what was asked. */
class ConnectionLost : CallFailed("connection lost")

/** The connection is fine, but the answer took too long. The server may have done what was asked. */
class NoAnswer : CallFailed("no answer")
