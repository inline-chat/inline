package chat.inline.core.engine.secure

import chat.inline.protocol.RealtimeV3Request
import chat.inline.protocol.RealtimeV3Response
import chat.inline.protocol.RealtimeV3Update
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.IOException
import java.util.concurrent.atomic.AtomicReference

/** The server doesn't know this key, or not any more. */
internal class KeyRefused : IOException("the server doesn't take this key")

/** The server ended this session. Only signing in again helps. */
internal class SessionOver : IOException("the session is over")

/** One WebSocket to `/realtime/v3`. First a key is made or [use]d, then there is a [Talk] over it. */
internal class Line private constructor(private val dice: Dice, private val ticks: () -> Long, private val heard: (RealtimeV3Update) -> Unit) : WebSocketListener() {
    private val start = Carrier.start(dice); private val carrier get() = start.second
    @Volatile private lateinit var socket: WebSocket
    private val opened = CompletableDeferred<Unit>()
    /** While there is no [talk] yet. One question, one answer. */
    private val packets = Channel<ByteArray>(4)
    @Volatile var talk: Talk? = null; private set

    private val end = AtomicReference<IOException>()
    /** Why the connection is over, or null while it isn't. [ended] comes right after. */
    val why: IOException? get() = end.get()
    val ended = Job()

    override fun onOpen(webSocket: WebSocket, response: Response) { if (webSocket.send(start.first.toByteString())) opened.complete(Unit) else end(IOException("not open")) }
    override fun onMessage(webSocket: WebSocket, bytes: ByteString) = try {
        carrier.unwrap(bytes.toByteArray())?.let { packet -> talk?.receive(packet) ?: need(packets.trySend(packet).isSuccess, "too much at once") } ?: Unit
    } catch (broken: IOException) { end(broken) }
    override fun onMessage(webSocket: WebSocket, text: String) = end(Broken("text"))
    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(1000, null)
        end(if (code != 4401) IOException("closed") else if (reason == "session_revoked_confirmed") SessionOver() else KeyRefused(), cut = false)
    }
    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = end(IOException("connection lost"))

    private fun end(why: IOException, cut: Boolean = true) {
        if (!end.compareAndSet(null, why)) return
        opened.completeExceptionally(why); packets.close(why); talk?.lost(why); if (cut && ::socket.isInitialized) socket.cancel()
        ended.complete()
    }

    fun close() {
        talk?.sendReceipts()
        end(IOException("closed by us"), cut = !socket.close(1000, null))
    }

    private fun send(packet: ByteArray) = socket.send(carrier.wrap(packet).toByteString()).also { if (!it) end(IOException("not open")) }

    /** Makes a new key, and talks under it from now on. */
    suspend fun agree(ring: List<ServerKey>, temporary: Boolean): Agreed {
        var last = 0L
        val made = agree(ring, temporary, dice) { body ->
            last = maxOf(last + 4, System.currentTimeMillis() / 1000 shl 32 or 4)
            send(pack(0L, last, body.size, body)); val answer = Reader(packets.receive())
            need(answer.long() == 0L, "encrypted too early"); answer.long(); val size = answer.int(); need(size > 0 && size % 4 == 0, "bad size")
            answer.raw(size).also { answer.end() }
        }
        use(made.key, made.salt, made.expires, made.serverTime * 1000L)
        return made
    }

    fun use(key: AuthKey, salt: Long, expires: Int?, time: Long = System.currentTimeMillis()) {
        val new = Talk(key, salt, expires, time, ticks, dice, ::send, heard); talk = new
        // It can have ended just now, before there was anyone to tell.
        why?.let(new::lost)
    }

    suspend fun invoke(request: RealtimeV3Request): RealtimeV3Response = wait { talk!!.invoke(request, it) }
    suspend fun ping() = wait { talk!!.ping(dice.long(), it) }
    suspend fun bind(permanent: AuthKey) = wait { talk!!.bind(permanent, it) }
    suspend fun <T> wait(ask: ((Result<T>) -> Unit) -> Unit): T {
        val answer = CompletableDeferred<T>()
        ask { said -> said.onSuccess(answer::complete).onFailure(answer::completeExceptionally) }
        return answer.await()
    }

    companion object {
        /** Throws an [IOException] when it can't. */
        suspend fun open(http: OkHttpClient, url: String, dice: Dice, ticks: () -> Long, heard: (RealtimeV3Update) -> Unit = {}): Line {
            val line = Line(dice, ticks, heard)
            line.socket = http.newWebSocket(Request.Builder().url(url).build(), line)
            try { line.opened.await() } catch (gone: Throwable) { line.socket.cancel(); throw gone }
            return line
        }
    }
}

/** A line for as long as [work] takes, which can return it to keep it. */
internal suspend fun <T> Line.orClose(work: suspend Line.() -> T): T = try { work() } catch (trouble: Throwable) { close(); throw trouble }
