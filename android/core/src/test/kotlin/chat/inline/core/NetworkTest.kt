package chat.inline.core

import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Connection
import chat.inline.core.engine.NoAnswer
import chat.inline.core.engine.PlainTransport
import chat.inline.core.engine.Refusal
import chat.inline.protocol.ClientMessage
import chat.inline.protocol.ConnectionInit
import chat.inline.protocol.ConnectionOpen
import chat.inline.protocol.Method
import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcError
import chat.inline.protocol.ServerProtocolMessage
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.encodeUtf8
import java.io.IOException
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Over real sockets. */
class NetworkTest {
    private val server = MockWebServer().also { it.start() }
    private val http = OkHttpClient()
    private val signIn = SignIn(http, server.url("/").toString().trimEnd('/'), Device("d", "Pixel", "0.1.0", 1, "16", "Europe/Berlin"))

    @AfterTest fun close() { server.close(); http.dispatcher.executorService.shutdown() }
    private fun answer(code: Int, body: String, vararg headers: Pair<String, String>) = server.enqueue(MockResponse.Builder().code(code).body(body).apply { headers.forEach { addHeader(it.first, it.second) } }.build())
    private fun run(body: suspend () -> Unit) = runBlocking { withTimeout(20_000) { body() } }

    private fun socket(listener: WebSocketListener) = server.enqueue(MockResponse.Builder().webSocketUpgrade(listener).build())
    private val transport get() = PlainTransport(http, server.url("/realtime").toString())

    @Test fun `messages travel as protobuf and the end is noticed`() = run {
        socket(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                assertEquals("secret", ClientMessage.ADAPTER.decode(bytes).connection_init?.token)
                webSocket.send(ServerProtocolMessage(id = 5, connection_open = ConnectionOpen()).encodeByteString()); webSocket.close(1000, null)
            }
        })
        val pipe = transport.open(); assertTrue(pipe.send(ClientMessage(id = 1, seq = 1, connection_init = ConnectionInit("secret"))))
        assertEquals(5, pipe.incoming.receive().id); assertTrue(pipe.incoming.receiveCatching().isClosed)
    }

    @Test fun `a server that can't tell whether it was done hasn't refused it`() = run {
        socket(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                val asked = ClientMessage.ADAPTER.decode(bytes)
                webSocket.send((if (asked.rpc_call == null) ServerProtocolMessage(connection_open = ConnectionOpen()) else ServerProtocolMessage(rpc_error = RpcError(asked.id, RpcError.Code.INTERNAL_ERROR, "", if (asked.rpc_call!!.method == Method.GET_ME) 504 else 503))).encodeByteString())
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
        })
        coroutineScope {
            val connection = Connection(transport, ConnectionInit("secret"), MutableStateFlow(Conditions(1, true)), System::currentTimeMillis); val running = launch { connection.run() }
            assertFailsWith<NoAnswer> { connection.call(RpcCall(Method.GET_ME), again = false) }; assertTrue(assertFailsWith<Refusal> { connection.call(RpcCall(Method.GET_CHATS), again = false) }.passing); running.cancel()
        }
    }

    @Test fun `something unreadable ends the connection`() = run {
        socket(object : WebSocketListener() { override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) { webSocket.send("\u000a\u007f".encodeUtf8()) } })
        assertTrue(transport.open().incoming.receiveCatching().isClosed)
    }

    @Test fun `no server is an ordinary failure`() = run { answer(503, ""); assertFailsWith<IOException> { transport.open() } }

    @Test fun `signing in`() = run {
        answer(200, """{"ok":true,"result":{"existingUser":true,"needsInviteCode":false,"challengeToken":"c"}}"""); answer(200, """{"ok":true,"result":{"userId":7,"token":"7:abc","user":{"id":7,"firstName":"You","pendingSetup":false}}}""")
        val sent = signIn.sendCode("a@b.c"); assertFalse(sent.needsInvite)
        val session = signIn.verify(sent, "123456"); assertEquals(7, session.user); assertTrue(session.named); assertFalse("abc" in session.toString())
        assertEquals("/v1/sendEmailCode", server.takeRequest().target)
        val verify = server.takeRequest(); assertEquals("/v1/verifyEmailCode", verify.target)
        val body = verify.body!!.utf8(); for (part in listOf(""""code":"123456"""", """"challengeToken":"c"""", """"clientType":"android"""", """"timezone":"Europe/Berlin"""")) assertTrue(part in body, body)
        assertFalse("inviteCode" in body)
    }

    @Test fun `a new account gets a name`() = run {
        for (user in listOf("""{"id":7}""", """{"id":7,"firstName":null}""", """{"id":7,"firstName":"7","pendingSetup":true}""")) {
            answer(200, """{"ok":true,"result":{"userId":7,"token":"7:abc","user":$user}}"""); val session = signIn.verify(CodeSent("a@b.c", "c", true), "123456", "AAAAAAAA"); assertFalse(session.named); server.takeRequest()
            answer(200, """{"ok":true,"result":{"user":{"id":7}}}"""); signIn.name(session, "You", "")
            val call = server.takeRequest(); assertEquals("/v1/updateProfile", call.target); assertEquals("Bearer 7:abc", call.headers["Authorization"]); assertTrue(""""firstName":"You"""" in call.body!!.utf8())
        }
    }

    @Test fun `an answer that ends halfway`() = run {
        server.enqueue(MockResponse.Builder().body("x".repeat(100_000)).onResponseBody(mockwebserver3.SocketEffect.CloseSocket()).build())
        assertFailsWith<SignInFailed> { signIn.sendCode("a@b.c") }.let { assertNull(it.why); assertTrue(it.passing) }
    }

    @Test fun `why it didn't work`() = run {
        suspend fun failure(code: Int, body: String, vararg headers: Pair<String, String>) = answer(code, body, *headers).let { assertFailsWith<SignInFailed> { signIn.sendCode("a@b.c") } }
        failure(400, """{"ok":false,"error":"EMAIL_INVALID"}""").let { assertEquals("EMAIL_INVALID", it.why); assertFalse(it.passing) }
        failure(420, "slow down", "retry-after" to "30").let { assertEquals("FLOOD", it.why); assertEquals(30, it.retryAfterSeconds) }
        failure(502, "<html>").let { assertEquals("HTTP_502", it.why); assertTrue(it.passing) }
        server.close(); assertNull(assertFailsWith<SignInFailed> { signIn.sendCode("a@b.c") }.why)
    }
}
