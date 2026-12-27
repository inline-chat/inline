package chat.inline.core.secure

import chat.inline.core.Session
import chat.inline.core.engine.Pipe
import chat.inline.core.engine.PlainTransport
import chat.inline.core.engine.secure.*
import chat.inline.protocol.AuthUpgradeDeclined
import chat.inline.protocol.ClientMessage
import chat.inline.protocol.ConnectionError
import chat.inline.protocol.ConnectionInit
import chat.inline.protocol.GetMeInput
import chat.inline.protocol.Method
import chat.inline.protocol.Ping
import chat.inline.protocol.RpcCall
import chat.inline.protocol.ServerProtocolMessage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** V3 and V2 over real sockets, against [SecureServer]. */
class ChoosingTransportTest {
    private val server = SecureServer()
    private val http = OkHttpClient()
    private val kept = Notebook()
    private val notes = CopyOnWriteArrayList<String>()
    @Volatile private var skipped = 0L
    private val ticks = { System.nanoTime() / 1_000_000 + skipped }

    private class Notebook : Keys {
        @Volatile var page: ByteArray? = null; @Volatile var full = false; @Volatile var signedOut = false; @Volatile var closed = false
        val now get() = page?.let(SecureKeys::from)
        override suspend fun load() = if (closed) throw IOException("not now") else now
        override suspend fun keep(new: SecureKeys) { if (signedOut) throw CancellationException("signed out"); if (full) throw IOException("full"); page = new.bytes() }
    }

    private fun phone() = ChoosingTransport(
        Session(7, "token"), kept, { notes += it }, ticks,
        SecureTransport(http, server.url.replaceFirst("http", "ws") + "/realtime/v3", kept, { listOf(SecureServer.SERVER) }, ticks),
    ) { PlainTransport(http, server.url.replaceFirst("http", "ws") + "/realtime", it) }

    @AfterTest fun close() { server.close(); http.dispatcher.executorService.shutdownNow() }

    private fun play(work: suspend CoroutineScope.() -> Unit) = runBlocking { withTimeout(30_000, work) }
    private suspend fun Pipe.next(): ServerProtocolMessage? = withTimeout(5_000) { incoming.receiveCatching().getOrNull() }
    /** As Connection begins. */
    private suspend fun Pipe.greet() = apply { assertTrue(send(ClientMessage(id = 1, connection_init = ConnectionInit(token = "token")))); assertTrue(next()?.connection_open != null) }
    private fun Pipe.ask(id: Long) = send(ClientMessage(id = id, rpc_call = RpcCall(method = Method.GET_ME, getMe = GetMeInput())))
    private suspend fun until(what: String, fits: () -> Boolean) { repeat(500) { if (fits()) return; delay(10) }; throw AssertionError("no $what: $notes ${server.log}") }

    /** A phone that has its keys, and the permanent one of them. */
    private suspend fun CoroutineScope.upgraded(): ChoosingTransport {
        val phone = phone(); val beside = launch(Dispatchers.Default) { phone.prepare() }
        phone.open().greet().close(); until("keys") { "keys for V3" in notes }; beside.cancel()
        // The last receipts of the lines that made them are still on their way.
        until("end of the upgrade") { server.open.get() == 0 }
        notes.clear(); server.log.clear(); return phone
    }

    @Test fun `from a token to keys, and then V3 with everything`() = play {
        val phone = phone(); val beside = launch(Dispatchers.Default) { phone.prepare() }
        val first = phone.open().greet(); until("keys") { "keys for V3" in notes }
        // The connection that is there stays.
        assertTrue(first.send(ClientMessage(id = 2, ping = Ping(5)))); assertEquals(5, first.next()?.pong?.nonce); first.close()
        assertEquals(listOf("V2 token", "V3 new permanent", "V3 upgrade token", "V3 new temporary", "V3 bound"), server.log); server.log.clear()

        val pipe = phone.open().greet(); assertEquals(listOf("V2", "keys for V3", "V3"), notes)
        // With the temporary key that the upgrade made, and the token isn't in the greeting.
        assertEquals(listOf("V3 ping", "V3 open"), server.log)
        assertTrue(pipe.ask(42)); pipe.next()!!.rpc_result!!.let { assertEquals(42, it.req_msg_id); assertEquals(7, it.getMe?.user?.id) }
        server.push(9); assertEquals(9, pipe.next()?.message?.update?.updates?.single()?.seq)
        assertTrue(pipe.send(ClientMessage(id = 43, ping = Ping(6)))); assertEquals(6, pipe.next()?.pong?.nonce)
        server.cut(); assertNull(pipe.next()); assertFalse(pipe.ask(44)); beside.cancel()
    }

    @Test fun `a temporary key that is over is replaced, and kept before it is used`() = play {
        val phone = upgraded(); val old = kept.now!!; server.known.remove(old.temporary!!.key.id.toHexString())
        phone.open().greet().close(); assertEquals(listOf("V3 unknown key", "V3 new temporary", "V3 bound", "V3 ping", "V3 open"), server.log)
        val new = kept.now!!; assertNotEquals(old.temporary!!.key.id.toHexString(), new.temporary!!.key.id.toHexString()); assertContentEquals(old.permanent.key.bytes, new.permanent.key.bytes); assertEquals(old.session, new.session)
        // A full phone goes on with it.
        server.known.remove(new.temporary!!.key.id.toHexString()); kept.full = true; phone.open().greet().close(); assertEquals("V3", notes.last())
    }

    @Test fun `a temporary key that lived long enough is replaced, by the server's clock`() = play {
        val phone = upgraded(); server.ahead = DAY * 4 / 5 + 5L
        phone.open().greet().close(); assertEquals(listOf("V3 wrong time", "V3 ping", "V3 new temporary", "V3 bound", "V3 ping", "V3 open"), server.log)
    }

    @Test fun `on a connection that lasts, a new key takes a new connection`() = play {
        val phone = upgraded(); val pipe = phone.open().greet(); skipped += DAY * 800L
        assertFalse(pipe.ask(5)); assertNull(pipe.next()); server.ahead = DAY * 4 / 5L; server.log.clear(); phone.open().greet().close(); assertTrue("V3 new temporary" in server.log)
    }

    @Test fun `a new salt and a wrong clock cost a question, not the connection`() = play {
        val phone = upgraded(); server.salt = 12; server.ahead = -3_600
        phone.open().greet().close(); assertEquals(listOf("V3 wrong time", "V3 wrong salt", "V3 ping", "V3 open"), server.log)
    }

    @Test fun `a permanent key that is gone leads back to V2 for a while`() = play {
        val phone = upgraded(); server.bound.clear(); server.known.clear()
        phone.open().greet().close(); assertEquals("V3 failed, KeyRefused: the server doesn't take this key", notes.first()); assertEquals("V2 token", server.log.last())
        server.log.clear(); phone.open().greet().close(); assertEquals(listOf("V2 token"), server.log)
        skipped += 300_000; phone.open().greet().close(); assertTrue("V3 unknown key" in server.log)
    }

    @Test fun `a session that is over is over, and not tried with V2`() = play {
        val phone = upgraded(); val pipe = phone.open().greet(); server.end("session_revoked_confirmed")
        assertEquals(ConnectionError.Reason.SESSION_REVOKED, pipe.next()?.connection_error?.reason); assertNull(pipe.next())
        server.sessionOver = true; server.log.clear(); val again = phone.open(); again.send(ClientMessage(connection_init = ConnectionInit(token = "token")))
        assertEquals(ConnectionError.Reason.SESSION_REVOKED, again.next()?.connection_error?.reason); assertNull(again.next()); assertEquals(emptyList(), server.log)
        // Any other reason is about the key, and the next connection finds out.
        server.sessionOver = false; val third = phone.open().greet(); server.end("authorization_unavailable"); assertNull(third.next())
    }

    @Test fun `cut at every step of a connection`() = play {
        val phone = upgraded(); val permanent = kept.now!!.permanent.key.id.toHexString()
        // With a new temporary key: three for the handshake, one to bind it, one to try it, one to open.
        for (step in 1..6) {
            kept.page = kept.now!!.let { SecureKeys(it.user, it.session, it.permanent) }.bytes(); skipped += 300_000; notes.clear(); server.cutAfter.set(step)
            phone.open().greet().close(); assertEquals("V2", notes.last(), "step $step"); assertTrue(notes.first().startsWith("V3 failed"), "step $step")
            assertEquals(step == 6, kept.now!!.temporary != null, "step $step: kept only once it works"); assertEquals(permanent, kept.now!!.permanent.key.id.toHexString())
            skipped += 300_000; phone.open().greet().close(); assertEquals("V3", notes.last(), "step $step")
        }
        // With the one from last time, which stays: a cut says nothing about it.
        for (step in 1..2) {
            val before = kept.now!!.temporary!!.key.id.toHexString(); skipped += 300_000; server.cutAfter.set(step); phone.open().greet().close(); assertEquals("V2", notes.last())
            skipped += 300_000; phone.open().greet().close(); assertEquals("V3", notes.last()); assertEquals(before, kept.now!!.temporary!!.key.id.toHexString())
        }
    }

    @Test fun `cut at every step of the upgrade`() = play {
        // Permanent: three, and the question. Temporary: three, bind, and who we are.
        for (step in 1..9) {
            kept.page = null; server.bound.clear(); notes.clear(); val phone = phone(); val beside = launch(Dispatchers.Default) { phone.prepare() }
            server.cutAfter.set(step); phone.open().greet().close(); until("end") { notes.size == 2 }; assertTrue(notes.last().startsWith("no keys"), "step $step: $notes")
            assertEquals(step > 3, kept.now != null, "step $step: kept before the server hears of it"); assertNull(kept.now?.session)
            // Not at once again.
            phone.open().greet().close(); delay(50); assertEquals(3, notes.size)
            skipped += 300_000; phone.open().greet().close(); until("keys, step $step") { "keys for V3" in notes }; assertEquals(70, kept.now!!.session)
            assertEquals(1, server.bound.size, "step $step: no key is left behind that nobody has"); beside.cancel()
        }
    }

    @Test fun `a staged key that the server forgot is replaced`() = play {
        val phone = phone(); server.declines = AuthUpgradeDeclined.Reason.INELIGIBLE; val beside = launch(Dispatchers.Default) { phone.prepare() }
        phone.open().greet().close(); until("no") { "no keys for V3: INELIGIBLE" in notes }; val first = kept.now!!.permanent.key.id.toHexString(); assertNull(kept.now!!.session)
        phone.open().greet().close(); assertEquals("V2", notes.last()); server.declines = null; server.known.clear(); skipped += 300_000
        phone.open().greet().close(); until("keys") { "keys for V3" in notes }; assertNotEquals(first, kept.now!!.permanent.key.id.toHexString()); beside.cancel()
    }

    @Test fun `the server can ask for V2, and it is remembered`() = play {
        val phone = upgraded(); server.wantsPlain = true; phone.open().greet().close(); assertEquals(listOf("the server asks for V2", "V2"), notes); assertTrue(kept.now!!.plain)
        notes.clear(); val later = phone(); val beside = launch(Dispatchers.Default) { later.prepare() }; server.wantsPlain = null; later.open().greet().close(); assertEquals(listOf("V2"), notes)
        until("change of mind") { !kept.now!!.plain }; later.open().greet().close(); assertEquals("V3", notes.last()); beside.cancel()
    }

    @Test fun `a server that says nothing gets six seconds`() = play {
        val phone = upgraded(); server.silent = true; val start = System.nanoTime(); phone.open().greet().close()
        assertEquals(listOf("V3 failed, too slow", "V2"), notes); assertTrue((System.nanoTime() - start) / 1_000_000 in 5_900..8_000)
    }

    @Test fun `keys that can't be read for a moment are left alone`() = play {
        val phone = upgraded(); val before = kept.page; kept.closed = true; val beside = launch(Dispatchers.Default) { phone.prepare() }
        phone.open().greet().close(); until("no") { notes.any { it.startsWith("no keys for V3, IOException") } }; assertEquals(listOf("the keys can't be read now", "V2"), notes.take(2)); assertEquals(listOf("V2 token"), server.log)
        kept.closed = false; assertContentEquals(before, kept.page); phone.open().greet().close(); assertEquals("V3", notes.last()); beside.cancel()
    }

    @Test fun `a connection that nobody waits for any more doesn't stay open`() = play {
        val phone = upgraded()
        // Whoever asks is held up until the connection is there, and doesn't want it any more by then.
        val asker = Executors.newSingleThreadExecutor(); val later = CountDownLatch(1)
        val asking = launch(asker.asCoroutineDispatcher()) { phone.open() }; asker.execute { later.await() }
        until("connection") { "V3 open" in server.log }; delay(200); assertEquals(1, server.open.get()); asking.cancel(); later.countDown(); asking.join()
        until("end") { server.open.get() == 0 }; asker.shutdown()
    }

    @Test fun `nothing is kept or used after signing out`() = play {
        val phone = upgraded(); kept.page = kept.now!!.let { SecureKeys(it.user, it.session, it.permanent) }.bytes(); val before = kept.page; kept.signedOut = true
        assertFailsWith<CancellationException> { phone.open() }; assertContentEquals(before, kept.page); assertFalse("V3 open" in server.log)
        kept.page = null; val beside = async(Dispatchers.Default) { phone().also { it.open().greet().close() }.prepare() }; assertFailsWith<CancellationException> { beside.await() }; assertNull(kept.page)
    }

    @Test fun `a server that isn't ours gets nothing`() = play {
        val other = SecureTransport(http, server.url.replaceFirst("http", "ws") + "/realtime/v3", kept, { PINNED }, ticks)
        assertFailsWith<Broken> { other.upgrade(7, "token", false) }; assertNull(kept.page); assertEquals(emptyList(), server.log)
    }
}
