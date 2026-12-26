package chat.inline.core

import androidx.room3.Room
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Sending
import chat.inline.core.data.Store
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Ledger
import chat.inline.core.engine.Link
import chat.inline.core.engine.Pipe
import chat.inline.core.engine.Step
import chat.inline.core.engine.Transport
import chat.inline.fixtures.person
import chat.inline.protocol.Chat
import chat.inline.protocol.Dialog
import chat.inline.protocol.GetChatResult
import chat.inline.protocol.GetChatsResult
import chat.inline.protocol.Message
import chat.inline.protocol.Method
import chat.inline.protocol.Peer
import chat.inline.protocol.PeerChat
import chat.inline.protocol.RpcError
import chat.inline.protocol.ServerProtocolMessage
import chat.inline.protocol.User
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/** Cases that went wrong once, each as it was found. */
class TroubleTest {
    /** Holds back the first answer to [method]. */
    private fun World.slow(method: Method, millis: Long) { var seen = false; server.later = { answer -> if (!seen && server.calls.last() == method) { seen = true; test.backgroundScope.launch { delay(millis); answer() } } else answer() } }

    @Test fun `a slow answer is waited for`() = world {
        server.post(TEAM, BOB, "x"); server.later = { answer -> test.backgroundScope.launch { delay(16_000); answer() } }
        start(); wait(120); assertEquals(Link.Online, account.link.value); assertEquals(listOf(TEAM), ids())
    }

    @Test fun `ten minutes of refusals are waited out`() = world {
        val until = clock() + 600_000; server.refuse = { if (it.method == Method.GET_CHATS && clock() < until) RpcError.Code.INTERNAL_ERROR else null }
        start(); wait(700); assertEquals(listOf(TEAM), ids())
    }

    @Test fun `messages from the time away are counted once`() = world {
        start(); wait(); away(); repeat(250) { server.post(TEAM, BOB, "$it") }; back(); assertEquals(250, unread())
        server.pushing = false; server.post(TEAM, BOB, "missed"); server.pushing = true; server.openElsewhere(TEAM); server.post(TEAM, BOB, "heard"); wait(); assertEquals(252, unread())
    }

    @Test fun `read elsewhere, and then more came`() = world {
        start(); wait(); server.post(TEAM, BOB, "old"); wait(); away()
        server.openElsewhere(TEAM); server.readElsewhere(TEAM); server.rename(TEAM, "B"); repeat(3) { server.post(TEAM, BOB, "$it") }; back()
        assertEquals(3, unread()); assertEquals("B", account.chats.first().single().chat.title)
    }

    @Test fun `a chat that is new to us has all its messages counted`() = world {
        start(); wait(); away(); server.chat(13, "New"); server.post(13, BOB, "0"); server.openElsewhere(13); repeat(4) { server.post(13, BOB, "$it") }; back(); assertEquals(5, unread(13))
    }

    @Test fun `a deleted space takes its chats along`() = world {
        server.chat(12, "In it", space = 5); server.chat(13, "Thread", space = 5, parent = 12); server.post(12, BOB, "x"); start(); wait(); assertEquals(setOf(12L, 13, TEAM), ids().toSet())
        server.deleteSpace(5); wait(); assertEquals(listOf(TEAM), ids()); assertTrue(problems.isEmpty(), "$problems")
    }

    @Test fun `a reaction from the time away shows on the open chat`() = world {
        start(); wait(); server.post(TEAM, BOB, "x"); server.react(TEAM, 1, BOB, "a"); wait(); assertEquals(server.reactions(TEAM), reactions()); away()
        server.react(TEAM, 1, BOB, "a"); server.react(TEAM, 1, BOB, "b"); val watching = test.backgroundScope.launch { account.watch(TEAM) }; back(); assertEquals(server.reactions(TEAM), reactions())
        away(); server.react(TEAM, 1, 3, "c"); back(); assertEquals(server.reactions(TEAM), reactions()); watching.cancel()
    }

    @Test fun `a thread that was deleted while away goes when it is opened`() = world {
        server.chat(14, "Thread", parent = TEAM); server.post(14, BOB, "x"); start(); wait(); assertEquals(setOf(14L, TEAM), ids().toSet())
        away(); server.deleteThread(14); back(); val watching = test.backgroundScope.launch { account.watch(14) }; wait(20); assertEquals(listOf(TEAM), ids()); watching.cancel()
    }

    @Test fun `threads go with the chat they are in`() = world {
        server.chat(14, "Thread", parent = TEAM); start(); wait(); away(); server.removeFrom(TEAM); back(); assertEquals(emptyList(), ids())
    }

    @Test fun `removed and added again while a page is on its way`() = world {
        start(); wait(); server.post(TEAM, BOB, "one"); wait(); away()
        server.removeAndAdd(TEAM); server.post(TEAM, BOB, "two"); slow(Method.GET_UPDATES, 500); back(20); assertEquals(2, unread()); assertEquals(listOf("one", "two"), opened(TEAM))
    }

    @Test fun `removed while a page is on its way`() = world {
        start(); wait(); server.post(TEAM, BOB, "one"); wait(); away(); server.post(TEAM, BOB, "two"); slow(Method.GET_UPDATES, 500)
        test.backgroundScope.launch { delay(200); server.removeFrom(TEAM) }; back(20); assertEquals(emptyList(), ids())
    }

    @Test fun `what an agent does between messages is no gap`() = world {
        start(); wait(); server.post(TEAM, BOB, "a"); wait(); val before = server.calls.size
        server.agentState(TEAM); server.agentState(TEAM); server.post(TEAM, BOB, "b"); wait(); assertEquals(listOf("a", "b"), texts(TEAM)); assertEquals(emptyList(), server.calls.drop(before))
    }

    @Test fun `the only message we have is deleted`() = world {
        server.chat(11, "Other"); server.post(11, BOB, "old"); wait(60); repeat(5) { server.post(TEAM, BOB, "$it") }; start(); wait()
        server.delete(TEAM, 5); wait(); assertEquals(listOf(TEAM, 11), ids()); assertEquals(listOf("3"), texts(TEAM)); assertEquals(4, unread()); assertFalse(Method.GET_THREAD_SUBTHREADS in server.calls)
        assertEquals(listOf("0", "1", "2", "3"), opened(TEAM))
    }

    @Test fun `a cleared chat is empty, and one of which a part was cleared is not`() = world {
        repeat(3) { server.post(TEAM, BOB, "$it") }; start(); wait(); wait(60); server.post(TEAM, BOB, "new"); wait()
        server.clear(TEAM, before = clock() / 1000 - 30); wait(); assertEquals(listOf("new"), texts(TEAM)); assertEquals(1, unread())
        server.clear(TEAM); wait(); assertEquals(emptyList(), texts(TEAM)); assertEquals(0, unread()); assertTrue(lines(TEAM).complete)
    }

    @Test fun `messages of one second keep their order`() = world {
        start(); wait(); away(); val texts = List(30) { "$it" }; texts.forEach { account.send(TEAM, it) }; assertEquals(texts, texts(TEAM)); back(); assertEquals(texts, server.messages(TEAM).map { it.second }); assertEquals(texts, texts(TEAM))
    }

    @Test fun `a message the server can't take holds nothing up`() = world {
        server.chat(20, "Two"); start(); wait(); server.refuse = { if (it.sendMessage?.message == "bad") RpcError.Code.INTERNAL_ERROR else null }
        account.send(TEAM, "bad"); account.send(TEAM, "after"); account.send(20, "elsewhere"); wait(1); assertEquals(listOf(5L to "elsewhere").map { it.second }, server.messages(20).map { it.second })
        wait(400); assertEquals(listOf("after"), server.messages(TEAM).map { it.second }); assertEquals(listOf(Sending.Failed, null), lines(TEAM).lines.map { it.sending })
        server.refuse = { null }; account.retry(lines(TEAM).lines.first().key); wait(); assertEquals(listOf("after", "bad"), texts(TEAM))
    }

    @Test fun `a message that only the server knows was sent`() = world {
        // Its answer is lost, the change it made is read with the others, and asked again the server only gives its number.
        start(); wait(); server.loseAnswerTo = Method.SEND_MESSAGE; account.send(TEAM, "mine"); wait(1); repeat(3) { server.post(TEAM, BOB, "$it") }; wait(30)
        assertEquals(listOf("mine", "0", "1", "2"), texts(TEAM)); assertTrue(lines(TEAM).lines.all { it.sending == null })
        server.loseAnswerTo = Method.SEND_MESSAGE; server.onSent = { chat, _ -> server.delete(chat, 5) }; account.send(TEAM, "gone at once"); wait(30); assertEquals(listOf("mine", "0", "1", "2"), texts(TEAM))
    }

    /** A frame arrives only when all of it is here, and everything else waits behind it. */
    private class Slow(private val server: Transport, private val bytesPerSecond: Int, private val on: CoroutineScope) : Transport {
        var opened = 0
        override suspend fun open(): Pipe {
            opened++; val pipe = server.open(); val arrived = Channel<ServerProtocolMessage>(Channel.UNLIMITED)
            on.launch { for (message in pipe.incoming) { delay(message.encode().size * 1000L / bytesPerSecond); arrived.trySend(message) }; arrived.close() }
            return object : Pipe by pipe { override val incoming = arrived }
        }
    }

    @Test fun `a long answer on a slow network is no lost connection`() = world {
        repeat(120) { server.chat(100L + it, "Chat $it"); server.post(100L + it, BOB, "x".repeat(if (it < 40) 3_000 else 500)) }
        val slow = Slow(server, 6_000, test.backgroundScope); start(transport = slow); wait(120); assertEquals(1, slow.opened); assertEquals(121, ids().size)
    }

    @Test fun `coming back to a connection that fell silent meanwhile`() = world {
        // Whenever it was left, a new connection is there soon.
        for (left in listOf(5_000L, 10_500, 15_000)) {
            var opened = 0; var silent = false
            start(transport = { opened++; val first = opened == 1; val pipe = server.open(); val heard = Channel<ServerProtocolMessage>(Channel.UNLIMITED)
                test.backgroundScope.launch { for (message in pipe.incoming) if (!(first && silent)) heard.trySend(message); heard.close() }
                object : Pipe by pipe { override val incoming = heard } })
            delay(left); silent = true; conditions.value = Conditions(1, false); delay(1_000); conditions.value = Conditions(1, true); wait(7); assertEquals(2, opened, "left after $left"); kill()
        }
    }

    @Test fun `a full disk ends nothing, and once there is room everything is there`() = world {
        var full = false
        start(ledger = { store -> object : Ledger by store { override suspend fun store(steps: List<Step>) = if (full) throw IllegalStateException("database or disk is full") else store.store(steps) } })
        wait(); full = true; server.post(TEAM, BOB, "one"); wait(100); assertEquals(emptyList(), texts(TEAM)); assertTrue(problems.isNotEmpty())
        full = false; wait(60); assertEquals(listOf("one"), texts(TEAM))
    }

    @Test fun `coming back while a long answer is overdue`() = world {
        var opened = 0; var silent = false
        start(transport = { opened++; val first = opened == 1; val pipe = server.open(); val heard = Channel<ServerProtocolMessage>(Channel.UNLIMITED)
            test.backgroundScope.launch { for (message in pipe.incoming) if (!(first && silent)) heard.trySend(message); heard.close() }
            object : Pipe by pipe { override val incoming = heard } })
        wait(); silent = true; val watching = test.backgroundScope.launch { account.watch(TEAM) }
        delay(22_000); conditions.value = Conditions(1, false); delay(1_000); assertEquals(1, opened); conditions.value = Conditions(1, true); wait(7); assertEquals(2, opened); watching.cancel()
    }

    @Test fun `leaving a chat whose messages are still on their way`() = world {
        repeat(50) { server.post(TEAM, BOB, "x".repeat(2_000)) }; val slow = Slow(server, 6_000, test.backgroundScope); start(transport = slow); wait(20)
        val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(1); watching.cancel(); wait(60); assertEquals(1, slow.opened)
    }

    @Test fun `leaving and coming back is a reason to try at once`() = world {
        server.reachable = false; start(); wait(100); delay(300); server.reachable = true
        conditions.value = Conditions(1, false); delay(100); conditions.value = Conditions(1, true); delay(50); assertEquals(Link.Online, account.link.value)
    }

    @Test fun `a chat that became ours is read after a restart too`() = world {
        start(); wait(); server.chat(20, "Old thread"); wait(100); server.refuse = { if (it.method == Method.GET_CHAT) RpcError.Code.INTERNAL_ERROR else null }
        server.add(20); wait(); kill(); server.refuse = { null }; wait(100); start(); wait(); assertEquals(setOf(20L, TEAM), ids().toSet())
    }

    @Test fun `the threads in a chat come back with it`() = world {
        server.chat(14, "Thread", parent = TEAM); server.chat(15, "Thread in it", parent = 14); val more = (100L..150).onEach { server.chat(it, "Thread", parent = TEAM) }; val all = setOf(TEAM, 14L, 15L) + more
        wait(100); start(); wait(); assertEquals(all, ids().toSet())
        server.removeAndAdd(TEAM); wait(); assertEquals(all, ids().toSet())
        away(); server.removeAndAdd(TEAM); back(); assertEquals(all, ids().toSet())
        server.removeFrom(TEAM); wait(100); assertEquals(emptySet(), ids().toSet()); server.addAgain(TEAM); wait(); assertEquals(all, ids().toSet())
        away(); server.removeFrom(TEAM); wait(100); server.addAgain(TEAM); server.refuse = { if (it.method == Method.GET_THREAD_SUBTHREADS) RpcError.Code.INTERNAL_ERROR else null }
        back(); kill(); server.refuse = { null }; start(); wait(); assertEquals(all, ids().toSet())
    }

    @Test fun `a thread that is ours in its own right stays without its chat`() = world {
        server.chat(14, "Ours", parent = TEAM); server.chat(15, "Not ours", parent = TEAM); server.post(14, BOB, "x"); start(); wait(); server.removeFrom(TEAM, exceptFrom = 14); wait()
        assertEquals(listOf(14L), ids()); assertEquals(1, unread(14)); server.post(14, BOB, "y"); wait(); assertEquals(2, unread(14)); assertEquals(emptyList(), store.positions().unclear)
    }

    @Test fun `joining a space with many chats doesn't hold up anything else`() = world {
        start(); wait(); val asked = ArrayList<Boolean>(); server.refuse = { call -> call.getChat?.let { asked += it.include_recent_messages }; null }
        server.later = { answer -> test.backgroundScope.launch { delay(300); answer() } }
        server.pushing = false
        val new = (100L..199).onEach { chat -> server.chat(chat, "New"); repeat(30) { server.post(chat, BOB, "x$it") } }; server.pushing = true; new.forEach { server.add(it) }
        server.pushing = false; server.post(TEAM, BOB, "a"); server.pushing = true; server.post(TEAM, BOB, "b"); delay(1_000); assertEquals(listOf("a", "b"), texts(TEAM))
        // Whoever opens one doesn't wait for the others, and gets all of its messages.
        val open = test.backgroundScope.launch { account.watch(199) }; delay(1_500); assertTrue(texts(199).size >= 20); open.cancel()
        wait(60); assertEquals((new + TEAM).toSet(), ids().toSet()); assertEquals(setOf("x29"), new.map { chat -> account.chats.first().single { it.chat.id == chat }.newest?.message }.toSet())
        assertEquals(1, asked.count { it }); assertEquals(listOf("x29"), texts(150)); assertFalse(lines(150).complete)
    }

    @Test fun `a chat opened while it is first read has its messages`() = world {
        start(); wait(); server.pushing = false; server.chat(20, "Old"); repeat(10) { server.post(20, BOB, "$it") }; server.pushing = true; wait(100); var held: (() -> Unit)? = null
        server.later = { if (server.calls.last() == Method.GET_MESSAGES && held == null) held = it else it() }
        server.add(20); wait(); val open = test.backgroundScope.launch { account.watch(20) }; wait(); held!!(); wait(); assertEquals(10, texts(20).size); open.cancel()
    }

    @Test fun `removed while the chat is stored for the first time`() = world {
        for (removed in listOf(20L, 14L)) {
            // Both ways out: from the chat itself, and from the one that the thread is in.
            server.chat(20, "Two"); server.chat(14, "Thread", parent = 20); kill(); start(ledger = { Sluggish(it) }); wait(20)
            server.chat(21, "New", parent = if (removed == 20L) null else 20L); wait(100)
            var held: (() -> Unit)? = null; server.later = { if (server.calls.last() == Method.GET_THREAD_SUBTHREADS && held == null) held = it else it() }
            server.add(21); wait(); server.post(TEAM, BOB, "x"); delay(10); held!!(); delay(10); server.removeFrom(if (removed == 20L) 21 else 20); wait(20)
            assertEquals(server.told(), ids().toSet()); server.later = { it() }
        }
    }

    /** Each commit takes a while, one after the other. */
    private class Sluggish(private val store: Ledger) : Ledger by store {
        private val one = Mutex()
        override suspend fun store(steps: List<Step>) = one.withLock { delay(50); store.store(steps) }
        override suspend fun replaceChat(chat: GetChatResult, threads: Collection<Long>) = one.withLock { delay(50); store.replaceChat(chat, threads) }
    }

    @Test fun `a direct chat is read under the person's name`() = world {
        server.chat(21, "", with = person(BOB, "Bob")); server.post(21, BOB, "hi"); start(); wait(); account.read(21, 1); assertEquals(BOB, server.readAs?.user?.user_id); assertEquals(0, unread(21))
        server.post(TEAM, BOB, "x"); wait(); account.read(TEAM, 1); assertEquals(TEAM, server.readAs?.chat?.chat_id)
    }

    /** With real threads. SQLite takes the whole process down when it is closed under a reader. */
    @Test fun `closing while the screens read`() = runBlocking(Dispatchers.Default) {
        val chats = List(1_500) { Chat(id = it + 1L, title = "Chat $it", seq = 1, last_msg_id = 1, peer_id = Peer(chat = PeerChat(it + 1L))) }
        val page = GetChatsResult(chats.map { Dialog(peer = it.peer_id, chat_id = it.id) }, chats, messages = chats.map { Message(id = 1, chat_id = it.id, message = "x") })
        repeat(25) {
            val store = Store(InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), Dispatchers.IO), Dispatchers.Default)
            val screens = listOf(launch { store.list().collect {} }, launch { store.lines(1, 50).collect {} }, launch { store.chat(1).collect {} })
            val work = launch { store.replaceAccount(User(id = 1), listOf(page), 0, 1) }
            delay(5); work.cancelAndJoin(); store.close(); assertFailsWith<CancellationException> { store.users(setOf(1)) }; screens.forEach { it.cancelAndJoin() }
        }
    }

    /** What someone sees who opens the chat. */
    private suspend fun World.opened(chat: Long): List<String?> { val open = test.backgroundScope.launch { account.watch(chat) }; wait(); open.cancel(); return texts(chat) }
    private suspend fun World.reactions(chat: Long = TEAM) = lines(chat).lines.associate { it.message.id to it.message.reactions?.reactions.orEmpty().map { r -> r.user_id to r.emoji }.toSet() }
}
