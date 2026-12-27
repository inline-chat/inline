package chat.inline.core.engine

import chat.inline.protocol.ClientMessage
import chat.inline.protocol.ServerProtocolMessage
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.io.IOException

/** Protobuf over a WebSocket inside TLS: the server's `/realtime`. [hear] gets every message before anyone else. */
class PlainTransport(private val http: OkHttpClient, private val url: String, private val hear: (ServerProtocolMessage) -> Unit = {}) : Transport {
    override suspend fun open(): Pipe {
        val opened = CompletableDeferred<Unit>()
        val incoming = Channel<ServerProtocolMessage>(Channel.UNLIMITED)
        val socket = http.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) { opened.complete(Unit) }
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                // Something we can't read is a broken connection, not a message to skip: an update could be lost with it.
                try { ServerProtocolMessage.ADAPTER.decode(bytes).let { hear(it); incoming.trySend(it) } } catch (_: IOException) { webSocket.cancel(); incoming.close() }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null); incoming.close() }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                opened.completeExceptionally(IOException(t)); incoming.close()
            }
        })
        try { opened.await() } catch (t: Throwable) { socket.cancel(); throw t }
        return object : Pipe {
            override val incoming = incoming
            override fun send(message: ClientMessage) = socket.send(ClientMessage.ADAPTER.encodeByteString(message))
            override fun close() { if (!socket.close(1000, null)) socket.cancel(); incoming.close() }
        }
    }
}
