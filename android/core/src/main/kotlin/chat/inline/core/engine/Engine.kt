package chat.inline.core.engine

import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcError
import chat.inline.protocol.RpcResult
import chat.inline.protocol.Update
import kotlinx.coroutines.flow.StateFlow

/**
 * Connection, encryption and sync. It decides what to ask the server and in which order, and never stores anything:
 * what must be kept goes to a [Ledger], which commits it together with the position it belongs to.
 *
 * [KotlinEngine] is the one in use. The other candidate is the shared Rust core (`crates/core-abi`), which would sit
 * behind this same interface.
 */
interface Engine {
    val link: StateFlow<Link>

    /** Works until it is cancelled, or until the server ends the session ([Link.Refused]). */
    suspend fun run()

    /** Asks the server and waits for the answer. With [again], a call whose connection ended is asked again on the next one. */
    suspend fun call(call: RpcCall, again: Boolean = true): RpcResult

    /** Updates that came inside the answer to a call of ours. The server doesn't push those to us as well. */
    fun answered(updates: List<Update>)

    /** Someone wants this chat: reads it if it isn't kept level yet, such as one opened from a link. With [changed], also what is new in it: something happened there that we didn't hear of. */
    fun need(chat: Long, changed: Boolean = false)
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
