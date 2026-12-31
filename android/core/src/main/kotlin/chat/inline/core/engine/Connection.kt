package chat.inline.core.engine

import chat.inline.protocol.ClientMessage
import chat.inline.protocol.ConnectionError
import chat.inline.protocol.ConnectionInit
import chat.inline.protocol.Method
import chat.inline.protocol.Ping
import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcResult
import chat.inline.protocol.ServerProtocolMessage
import chat.inline.protocol.Update
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ReceiveChannel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.dropWhile
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random

/** Makes one connection. Encrypted or not, the messages on it are the same. */
fun interface Transport {
    /** Throws an [IOException] when it can't. */
    suspend fun open(): Pipe
}

interface Pipe {
    /** Closed when the connection ends, from either side. */
    val incoming: ReceiveChannel<ServerProtocolMessage>

    /** False when the connection is gone. */
    fun send(message: ClientMessage): Boolean
    fun close()
}

/** Keeps one connection open while there is a network and someone is looking, and carries calls over it. */
class Connection(
    private val transport: Transport,
    private val hello: ConnectionInit,
    private val conditions: StateFlow<Conditions>,
    /** Milliseconds since 1970. */
    private val clock: () -> Long,
    private val random: Random = Random.Default,
) {
    sealed interface Event {
        data object Opened : Event
        class Pushed(val updates: List<Update>) : Event
        class Needed(val chat: Long, val changed: Boolean) : Event

        /** Everything the server sent before some answer has been handled. */
        class Turn(val came: CompletableDeferred<Unit>) : Event
        /** See [Sync.settle]. */
        class Settle(val bucket: Bucket, val look: Boolean, val came: CompletableDeferred<Unit>) : Event
    }

    private sealed interface End {
        class Lost(val lasted: Long) : End
        data object NetworkChanged : End
        data object Hidden : End
        data object Refused : End
    }

    private val _link = MutableStateFlow(Link.Waiting)
    val link: StateFlow<Link> = _link.asStateFlow()

    private val _stranger = MutableStateFlow(false); private var unknown = 0
    /** The server says again and again that it doesn't know this session. That can still pass, so it is the person who decides to sign in again. */
    val stranger: StateFlow<Boolean> = _stranger.asStateFlow()

    /** What the server sends by itself, in order. */
    val events = Channel<Event>(Channel.UNLIMITED)

    /** The connection that takes calls. */
    private val current = MutableStateFlow<Pipe?>(null)
    private val calls = ConcurrentHashMap<Long, CompletableDeferred<RpcResult>>()
    /** The calls whose answer can be long and is still to come, also when nobody waits for it any more. */
    private val owed = ConcurrentHashMap.newKeySet<Long>()
    private val checkNow = Channel<Unit>(Channel.CONFLATED)
    /** Everything that came, counted. */
    private val signs = MutableStateFlow(0L)
    private var lastId = 0L
    private val sent = AtomicInteger()

    suspend fun run() {
        var failures = 0
        while (true) {
            _link.value = Link.Waiting
            val start = conditions.first { it.network != null && it.wanted }
            _link.value = Link.Connecting
            when (val end = attempt(start.network!!)) {
                End.Refused -> { _link.value = Link.Refused; return }
                End.Hidden, End.NetworkChanged -> failures = 0
                is End.Lost -> {
                    failures = if (end.lasted >= GOOD_CONNECTION) 1 else failures + 1
                    // A new network or the app coming back is worth trying at once.
                    val before = conditions.value
                    if (withTimeoutOrNull(wait(failures)) { conditions.dropWhile { it == before }.first { it.network != null && it.wanted } } != null) failures = 0
                }
            }
        }
    }

    /** 0.6 s to 8 s over seven failures, spread so that phones that lost the server together don't come back together. */
    private fun wait(failures: Int): Long = (min(8_000.0, 200 + failures.toDouble().pow(1.5) * 400) * (0.8 + random.nextDouble() * 0.4)).toLong()

    private suspend fun attempt(network: Long): End = coroutineScope {
        val end = CompletableDeferred<End>()
        launch {
            var left: Long? = null; var hurry = conditions.value.hurry
            conditions.collectLatest {
                if (it.network != network) end.complete(End.NetworkChanged)
                // Until now it was looked after only now and then.
                if (it.hurry && !hurry && left == null) checkNow.trySend(Unit); hurry = it.hurry
                if (it.wanted) {
                    // While the phone sleeps no delay goes on, so one that was left hours ago can seem to be there still.
                    val away = clock() - (left ?: return@collectLatest); left = null
                    if (away in 0 until STAY_AFTER_LEAVING) checkNow.trySend(Unit) else end.complete(End.Hidden)
                    return@collectLatest
                }
                if (left == null) left = clock()
                delay(STAY_AFTER_LEAVING)
                end.complete(End.Hidden)
            }
        }
        launch { end.complete(converse()) }
        end.await().also { coroutineContext.cancelChildren() }
    }

    private suspend fun converse(): End {
        var opened: Pipe? = null
        // It can open just as the time is over or nobody wants it any more.
        try { withTimeoutOrNull(PATIENCE) { opened = transport.open() } } catch (_: IOException) {} catch (cancelled: CancellationException) { opened?.close(); throw cancelled }
        val pipe = opened ?: return End.Lost(0)
        var openedAt = 0L
        try {
            pipe.send(ClientMessage(id = nextId(), seq = sent.incrementAndGet(), connection_init = hello))
            // The server answers the greeting before anything else. A refused one comes as an error.
            val welcome = withTimeoutOrNull(PATIENCE) { pipe.incoming.receiveCatching().getOrNull() } ?: return End.Lost(0)
            if (welcome.connection_error != null) return ended(welcome.connection_error!!, 0)
            if (welcome.connection_open == null) return End.Lost(0)

            openedAt = clock()
            checkNow.tryReceive()
            current.value = pipe
            events.send(Event.Opened)
            _link.value = Link.Online; unknown = 0; _stranger.value = false
            return coroutineScope {
                val heard = Heard()
                val listening = launch { while (true) { if (!alive(pipe, heard)) { pipe.close(); break } } }
                var end: End? = null
                for (message in pipe.incoming) {
                    heard.count++; signs.update { it + 1 }
                    message.connection_error?.let { end = ended(it, clock() - openedAt) }
                    if (end != null) break
                    receive(message)
                }
                listening.cancel()
                end ?: End.Lost(clock() - openedAt)
            }
        } finally {
            current.value = null
            if (_link.value == Link.Online) _link.value = Link.Connecting
            pipe.close()
            calls.keys.forEach { calls.remove(it)?.completeExceptionally(ConnectionLost()) }
            owed.clear()
        }
    }

    /** Only a revoked session is final: the server uses the other reasons for passing trouble too. */
    private fun ended(error: ConnectionError, lasted: Long): End {
        if (error.reason == ConnectionError.Reason.INVALID_AUTH && ++unknown >= UNKNOWN_FOR_SURE) _stranger.value = true
        return if (error.reason == ConnectionError.Reason.SESSION_REVOKED) End.Refused else End.Lost(lasted)
    }

    private class Heard { @Volatile var count = 0L }

    /** Waits for the next check, then asks for a sign of life. Anything that arrives counts, not only the answer. */
    private suspend fun alive(pipe: Pipe, heard: Heard): Boolean {
        var hurry = withTimeoutOrNull(if (conditions.value.hurry) PING_EVERY else PING_SELDOM) { checkNow.receive() } != null
        while (true) {
            val before = heard.count
            if (!pipe.send(ClientMessage(id = nextId(), seq = sent.incrementAndGet(), ping = Ping(random.nextLong(Long.MAX_VALUE))))) return false
            // Someone who comes back to the app meanwhile shouldn't have to wait for a slow check.
            if (withTimeoutOrNull(if (hurry) HURRY else PATIENCE) { checkNow.receive() } != null) { hurry = true; continue }
            if (heard.count != before) return true
            // A long answer holds everything behind it back, and shows only when all of it is here.
            if (hurry || owed.isEmpty()) return false
            if (withTimeoutOrNull(LONG_ANSWER - PATIENCE) { checkNow.receive() } == null) return heard.count != before
            hurry = true
        }
    }

    private suspend fun receive(message: ServerProtocolMessage) {
        (message.rpc_result?.req_msg_id ?: message.rpc_error?.req_msg_id)?.let { owed -= it }
        message.rpc_result?.let { calls.remove(it.req_msg_id)?.complete(it) }
        // 504: the server gave up waiting for itself, and can't say whether it was done.
        message.rpc_error?.let { calls.remove(it.req_msg_id)?.completeExceptionally(if (it.code == 504) NoAnswer() else Refusal(it.error_code, it.message, it.retry_after_seconds, it.code)) }
        message.message?.update?.let { events.send(Event.Pushed(it.updates)) }
    }

    /** Waits for a connection, then for the answer. A slow answer is no lost connection: whether that is alive shows by itself. */
    suspend fun call(call: RpcCall, again: Boolean): RpcResult {
        var asked = Long.MAX_VALUE
        val answer = withTimeoutOrNull(CALL_IN_ALL) {
            var lost: Pipe? = null; var result: RpcResult? = null
            while (result == null) {
                // Not the one that just failed us: it can still look open for a moment.
                val pipe = combine(link, current) { link, pipe -> if (link == Link.Refused) throw ConnectionLost() else pipe }.first { it != null && it !== lost }!!
                asked = clock()
                try { result = ask(pipe, call) } catch (gone: ConnectionLost) { if (!again) throw gone; lost = pipe }
            }
            result
        }
        // It may have waited for a connection until now. Only a server that had time to answer gave none.
        return answer ?: throw if (current.value == null || clock() - asked < LONG_ANSWER) ConnectionLost() else NoAnswer()
    }

    private suspend fun ask(pipe: Pipe, call: RpcCall): RpcResult {
        val id = nextId(); val answer = CompletableDeferred<RpcResult>()
        calls[id] = answer
        try {
            if (call.method != Method.SEND_MESSAGE && call.method != Method.READ_MESSAGES) owed += id
            // The second look is for a connection that ended just before the call was on the list.
            if (!pipe.send(ClientMessage(id = id, seq = sent.incrementAndGet(), rpc_call = call)) || current.value !== pipe) throw ConnectionLost()
            return answer.await()
        } finally { calls.remove(id) }
    }

    /** Like [call], and returns after everything the server sent before the answer has been handled. */
    suspend fun callInTurn(call: RpcCall): RpcResult {
        val result = call(call, again = false)
        CompletableDeferred<Unit>().also { events.send(Event.Turn(it)) }.await()
        return result
    }

    /** Asks for a sign of life now. */
    fun check() { checkNow.trySend(Unit) }
    /** The same, and waits until there was one or the connection was given up. */
    suspend fun checked() { val before = signs.value; check(); withTimeoutOrNull(HURRY + 500) { combine(signs, _link) { now, link -> now != before || link != Link.Online }.first { it } } }

    /** Seconds since 2025 and a count, always rising, also when the clock goes back. */
    @Synchronized private fun nextId(): Long {
        val now = (clock() / 1000 - 1_735_689_600) shl 32
        lastId = maxOf(now, lastId + 1)
        return lastId
    }

    private companion object {
        const val PATIENCE = 10_000L
        /** When someone waits for it. */
        const val HURRY = 5_000L
        const val PING_EVERY = 10_000L
        /** While nobody looks. Each one wakes the phone's radio. Well within the time after which the server gives up on a silent one. */
        const val PING_SELDOM = 240_000L
        const val STAY_AFTER_LEAVING = 30_000L
        const val GOOD_CONNECTION = 20_000L
        const val LONG_ANSWER = 30_000L
        const val CALL_IN_ALL = 60_000L
        const val UNKNOWN_FOR_SURE = 5
    }
}
