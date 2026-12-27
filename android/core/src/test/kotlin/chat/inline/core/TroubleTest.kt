package chat.inline.core

import androidx.room3.Room
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Sending
import chat.inline.core.data.Store
import chat.inline.core.engine.Bucket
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
import chat.inline.protocol.RpcCall
import chat.inline.protocol.InputPeer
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
import kotlin.test.assertNull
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
        server.delete(TEAM, 5); wait(); assertEquals(listOf(TEAM, 11), ids()); assertEquals(listOf("3"), texts(TEAM)); assertEquals(4, unread())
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
        server.loseAnswerTo = Method.SEND_MESSAGE; server.onSent = { chat, _ -> server.onSent = { _, _ -> }; server.delete(chat, 5) }; account.send(TEAM, "gone at once"); wait(30)
        // Deleted before it was sent again: the server doesn't know it any more and takes it as a new one.
        assertEquals(listOf("mine", "0", "1", "2", "gone at once"), texts(TEAM)); assertTrue(lines(TEAM).lines.all { it.sending == null })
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
        server.chat(20, "Ours once"); start(); wait(); server.removeFrom(20); wait(100); server.refuse = { if (it.method == Method.GET_CHATS) RpcError.Code.INTERNAL_ERROR else null }
        server.addAgain(20); wait(); assertEquals(listOf(TEAM), ids()); kill(); server.refuse = { null }; wait(100); start(); wait(); assertEquals(setOf(20L, TEAM), ids().toSet()); assertNull(store.positions().missing)
    }

    @Test fun `the threads in a chat come back with it`() = world {
        server.chat(14, "Thread", parent = TEAM); server.chat(15, "Thread in it", parent = 14); val more = (100L..150).onEach { server.chat(it, "Thread", parent = TEAM) }; val all = setOf(TEAM, 14L, 15L) + more
        wait(100); start(); wait(); assertEquals(all, ids().toSet())
        server.removeAndAdd(TEAM); wait(); assertEquals(all, ids().toSet())
        away(); server.removeAndAdd(TEAM); back(); assertEquals(all, ids().toSet())
        server.removeFrom(TEAM); wait(100); assertEquals(emptySet(), ids().toSet()); server.addAgain(TEAM); wait(); assertEquals(all, ids().toSet())
        away(); server.removeFrom(TEAM); wait(100); server.addAgain(TEAM); server.refuse = { if (it.method == Method.GET_CHATS) RpcError.Code.INTERNAL_ERROR else null }
        back(); kill(); server.refuse = { null }; start(); wait(); assertEquals(all, ids().toSet())
    }

    @Test fun `a thread that is ours in its own right stays without its chat`() = world {
        server.chat(14, "Ours", parent = TEAM); server.chat(15, "Not ours", parent = TEAM); server.post(14, BOB, "x"); start(); wait(); server.removeFrom(TEAM, exceptFrom = 14); wait()
        assertEquals(listOf(14L), ids()); assertEquals(1, unread(14)); server.post(14, BOB, "y"); wait(); assertEquals(2, unread(14)); assertEquals(emptyList(), store.positions().unclear)
    }

    @Test fun `chats that nobody opened are left alone`() = world {
        start(); wait(); away(); val new = (100L..199).onEach { chat -> server.chat(chat, "New", open = false); server.add(chat); repeat(30) { server.post(chat, BOB, "x$it") } }; val before = server.calls.size; back()
        // Asking the server for one would put it into the person's lists.
        new.forEach { server.post(it, BOB, "y") }; wait(60); assertEquals(listOf(TEAM), ids()); assertEquals(setOf(Bucket.Account, Bucket.Chat(TEAM)), store.positions().buckets.keys); assertFalse(Method.GET_CHAT in server.calls.drop(before))
        // Whoever opens one gets all of its messages, and it stays out of the main list until the person puts it there.
        val open = test.backgroundScope.launch { account.watch(199) }; wait(); assertEquals("y", texts(199).last()); assertTrue(texts(199).size >= 20); assertEquals(listOf(TEAM), ids())
        server.openElsewhere(199); wait(); assertEquals(setOf(199L, TEAM), ids().toSet()); server.openElsewhere(199, false); wait(); assertEquals(listOf(TEAM), ids()); open.cancel()
    }

    @Test fun `many chats that were opened don't hold up anything else`() = world {
        start(); wait(); val asked = ArrayList<Boolean>(); server.refuse = { call -> call.getChat?.let { asked += it.include_recent_messages }; null }
        server.later = { answer -> test.backgroundScope.launch { delay(300); answer() } }
        server.pushing = false
        val new = (100L..199).onEach { chat -> server.chat(chat, "New"); repeat(30) { server.post(chat, BOB, "x$it") } }; server.pushing = true; new.forEach { server.openElsewhere(it) }
        server.pushing = false; server.post(TEAM, BOB, "a"); server.pushing = true; val watching = test.backgroundScope.launch { account.watch(TEAM) }; server.post(TEAM, BOB, "b"); delay(1_000); assertEquals(listOf("a", "b"), texts(TEAM)); watching.cancel()
        // Whoever opens one doesn't wait for the others, and gets all of its messages.
        val open = test.backgroundScope.launch { account.watch(199) }; delay(1_500); assertTrue(texts(199).size >= 20); open.cancel()
        wait(60); assertEquals((new + TEAM).toSet(), ids().toSet()); assertEquals(setOf("x29"), new.map { chat -> account.chats.first().single { it.chat.id == chat }.newest?.message }.toSet())
        assertEquals(1, asked.count { it }); assertEquals(listOf("x29"), texts(150)); assertFalse(lines(150).complete)
    }

    @Test fun `the chat on screen goes first, whatever else was missed`() = world {
        val many = (100L..299).onEach { server.chat(it, "Chat"); server.post(it, BOB, "old") }; start(); wait(); away(); (many + TEAM).forEach { server.post(it, BOB, "new") }
        server.later = { answer -> test.backgroundScope.launch { delay(500); answer() } }
        val watching = test.backgroundScope.launch { account.watch(TEAM) }; back(2); assertEquals(listOf("new"), texts(TEAM)); assertTrue(many.count { "new" in texts(it) } < 20); watching.cancel()
        wait(60); assertEquals(setOf("new"), many.map { texts(it).last() }.toSet())
    }

    @Test fun `chats that can't be read hold nothing up`() = world {
        start(); wait(); val broken = (100L..109).onEach { server.chat(it, "Broken") }; server.chat(110, "Whole"); server.refuse = { if (it.getChat?.peer_id?.chat?.chat_id in broken) RpcError.Code.INTERNAL_ERROR else null }
        (broken + 110).forEach { server.openElsewhere(it) }; wait(10); assertTrue(110 in here(110)); server.refuse = { null }; wait(120); assertEquals((broken + 110 + TEAM).toSet(), ids().toSet())
    }

    @Test fun `what the account changed while a chat was read stays changed`() {
        // The answer is from before the change and comes after it, whether it has the whole chat, its changes or a page of the list.
        for (asked in listOf(Method.GET_CHAT, Method.GET_UPDATES, Method.GET_CHATS)) for (change in listOf<World.() -> Unit>({ server.openElsewhere(20, false) }, { server.archiveElsewhere(20) })) world {
            var held: (() -> Unit)? = null; if (asked != Method.GET_CHAT) { server.chat(20, "Two"); server.post(20, BOB, "x") }
            start(); wait(); if (asked == Method.GET_CHATS) { server.removeFrom(20); wait() }
            server.later = { if (server.calls.last() == asked && held == null) held = it else it() }
            when (asked) {
                Method.GET_CHAT -> { server.chat(20, "Two"); server.post(20, BOB, "x"); server.openElsewhere(20) }
                Method.GET_UPDATES -> { server.pushing = false; server.post(20, BOB, "y"); server.pushing = true; server.post(20, BOB, "z") }
                else -> server.addAgain(20)
            }
            delay(100); server.later = { it() }; assertTrue(held != null, "$asked wasn't asked"); change(); delay(100); held(); wait()
            assertEquals(listOf(TEAM), ids(), "$asked"); assertEquals(server.messages(20).last().second, texts(20).last()); assertEquals(server.unread(20), unread(20))
        }
    }

    /** Holds back the first answer to [method] from now on, or the refusal. */
    private fun World.hold(method: Method, about: (InputPeer?) -> Boolean = { true }): () -> Unit {
        var held: (() -> Unit)? = null; var last: RpcCall? = null; server.refuse = { last = it; null }
        server.later = { val call = last!!; if (call.method == method && held == null && about(call.getChat?.peer_id ?: call.getUpdates?.bucket?.chat?.peer_id)) held = it else it() }
        return { server.later = { it() }; held!!() }
    }

    @Test fun `what the account changed while a chat was read for the first time stays changed`() = world {
        // Nothing is stored of the chat yet that the change could be written to.
        server.chat(20, "Two", open = false); start(); wait(); val release = hold(Method.GET_CHAT); val watching = test.backgroundScope.launch { account.watch(20) }; wait(1)
        server.archiveElsewhere(20); wait(1); release(); wait(); assertEquals(true, dialog(20).archived); watching.cancel()
    }

    @Test fun `what changes while the whole account is read is not forgotten`() = world {
        // All of this without a new connection, which would find it anyway.
        server.chat(20, "Two"); server.longest = 5; start(); wait(); server.pushing = false; repeat(8) { server.openElsewhere(20, it % 2 == 1) }; server.pushing = true
        val release = hold(Method.GET_CHATS); server.openElsewhere(20); wait(); server.openElsewhere(20, false); wait(); release(); wait(); assertEquals(listOf(TEAM), ids())
    }

    @Test fun `a message to a chat that is just coming is not forgotten`() = world {
        server.chat(20, "Two"); server.post(20, BOB, "a"); start(); wait(); server.removeFrom(20); wait()
        val release = hold(Method.GET_CHATS); server.addAgain(20); wait(); server.post(20, BOB, "b"); wait(); release(); wait(); assertEquals("b", texts(20).last()); assertEquals(2, unread(20))
    }

    @Test fun `a no from before the chat came back doesn't count`() = world {
        // Someone has it open, or a thread in it, while it is away.
        server.chat(20, "Two"); server.chat(22, "Thread", parent = 20); listOf(20L, 22L).forEach { server.post(it, BOB, "a") }; start(); wait()
        for (open in listOf(20L, 22L)) {
            server.removeFrom(20); wait(); val release = hold(Method.GET_CHAT) { it?.chat?.chat_id == open }; val watching = test.backgroundScope.launch { account.watch(open) }; wait(1)
            server.addAgain(20); wait(1); release(); wait(); assertEquals(setOf(TEAM, 20L, 22L), ids().toSet(), "with $open on screen"); server.post(open, BOB, "b$open"); wait(); assertEquals("b$open", texts(open).last()); watching.cancel()
        }
    }

    @Test fun `an answer from before the whole account was read brings nothing back`() = world {
        server.longest = 5; server.chat(20, "Two"); start(); wait(); away(); repeat(8) { server.post(20, BOB, "$it"); server.openElsewhere(TEAM, it % 2 == 1) }
        val chat = hold(Method.GET_CHAT) { it?.chat?.chat_id == 20L }; val later = server.later; var me: (() -> Unit)? = null; server.later = { if (server.calls.last() == Method.GET_ME) me = it else later(it) }
        back(); server.pushing = false; server.removeFrom(20); server.pushing = true; me!!(); wait(); assertEquals(listOf(TEAM), ids()); chat(); wait(); assertEquals(listOf(TEAM), ids())
    }

    @Test fun `a chat on screen that was taken away and given back has its messages`() = world {
        repeat(10) { server.post(TEAM, BOB, "$it") }; start(); wait(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(); assertEquals(10, texts(TEAM).size)
        server.removeAndAdd(TEAM); wait(); assertEquals(10, texts(TEAM).size); watching.cancel()
    }

    @Test fun `the list is looked through once, after everything that happened`() = world {
        repeat(200) { server.chat(100L + it, "Chat") }; start(); wait(); away(); repeat(9) { server.removeAndAdd(299L - it); repeat(90) { i -> server.openElsewhere(TEAM, i % 2 == 1) } }
        server.later = { answer -> test.backgroundScope.launch { delay(100); answer() } }; val before = server.calls.size; back(30)
        assertEquals(server.kept(), ids().toSet()); assertEquals(1, server.calls.drop(before).count { it == Method.GET_CHATS })
    }

    @Test fun `a chat opened while the account has much to read doesn't wait for it`() = world {
        start(); wait(); server.chat(20, "Two", open = false); server.post(20, BOB, "x"); away(); repeat(900) { server.openElsewhere(TEAM, it % 2 == 1) }
        server.later = { answer -> test.backgroundScope.launch { delay(1_000); answer() } }
        val open = test.backgroundScope.launch { account.watch(20) }; back(4); assertEquals(listOf("x"), texts(20)); open.cancel(); wait(60); assertEquals(server.kept(), ids().toSet())
    }

    @Test fun `a chat opened while it is first read has its messages`() = world {
        start(); wait(); server.pushing = false; server.chat(20, "Old"); repeat(10) { server.post(20, BOB, "$it") }; server.pushing = true; wait(100); var held: (() -> Unit)? = null
        server.later = { if (server.calls.last() == Method.GET_MESSAGES && held == null) held = it else it() }
        server.openElsewhere(20); wait(); val open = test.backgroundScope.launch { account.watch(20) }; wait(); held!!(); wait(); assertEquals(10, texts(20).size); open.cancel()
    }

    @Test fun `removed while the chat is stored for the first time`() {
        // Both ways in: opened on another device, and found in the list. Both ways out: from the chat itself, and from the one that the thread is in.
        for (asked in listOf(Method.GET_CHAT, Method.GET_CHATS)) for (thread in listOf(false, true)) world {
            val left = if (thread) 20L else 21L; server.chat(20, "Two"); if (asked == Method.GET_CHATS) { server.chat(21, "New", parent = 20L.takeIf { thread }); server.removeFrom(left) }
            start(ledger = { Sluggish(it) }); wait(20); var held: (() -> Unit)? = null; server.later = { if (server.calls.last() == asked && held == null) held = it else it() }
            if (asked == Method.GET_CHAT) { server.chat(21, "New", parent = 20L.takeIf { thread }); server.openElsewhere(21) } else server.addAgain(left)
            wait(); assertTrue(held != null, "$asked wasn't asked"); server.post(TEAM, BOB, "x"); delay(10); held(); delay(10); server.removeFrom(left); wait(20)
            assertEquals(server.kept(), ids().toSet(), "$asked, thread: $thread"); assertEquals(server.ours(), here(TEAM, 20, 21).toSet())
        }
    }

    /** Each commit takes a while, one after the other. */
    private class Sluggish(private val store: Ledger) : Ledger by store {
        private val one = Mutex()
        override suspend fun store(steps: List<Step>) = one.withLock { delay(50); store.store(steps) }
        override suspend fun replaceChat(chat: GetChatResult, newest: Message?, justOne: Boolean) = one.withLock { delay(50); store.replaceChat(chat, newest, justOne) }
        override suspend fun add(page: GetChatsResult, missing: Long?) = one.withLock { delay(50); store.add(page, missing) }
    }

    @Test fun `a direct chat that was started on another device appears with what is written in it`() = world {
        start(); wait(); server.chat(21, "", with = person(3, "Carol")); server.post(21, 1, "hi Carol"); wait(); assertEquals(listOf(21L, TEAM), ids()); server.post(21, 3, "hi"); wait(); assertEquals(1, unread(21))
        // The same while there is no connection, and while the whole account is read.
        away(); server.chat(22, "", with = person(4, "Dan")); server.post(22, 4, "hi"); back(); assertEquals(server.kept(), ids().toSet())
    }

    @Test fun `a direct chat that starts while the whole account is read is not forgotten`() = world {
        var held: (() -> Unit)? = null; server.later = { if (server.calls.last() == Method.GET_CHATS && held == null) held = it else it() }
        start(); wait(1); server.chat(21, "", with = person(3, "Carol")); server.post(21, 1, "hi Carol"); held!!(); wait(); assertEquals(server.kept(), ids().toSet())
    }

    @Test fun `a chat in which an agent is writing opens and pages back like any other`() = world {
        repeat(130) { server.post(TEAM, BOB, "$it") }; start(); wait()
        server.later = { answer -> test.backgroundScope.launch { delay(400); answer() } }; var writing = 0
        test.backgroundScope.launch { while (true) { delay(150); server.edit(TEAM, 130, "129 ${++writing}") } }; val watching = test.backgroundScope.launch { account.watch(TEAM) }
        wait(3); assertEquals((80..128).map { "$it" }, texts(TEAM, 200).dropLast(1)); account.older(TEAM, lines(TEAM, 200)); assertEquals((30..128).map { "$it" }, texts(TEAM, 200).dropLast(1))
        assertEquals("129 $writing", texts(TEAM).last()); watching.cancel()
    }

    @Test fun `what was said in a call before the chat was opened is all there`() {
        // Its lines aren't what the list shows, so nothing says that there are any. Some come before the app looks, some after.
        for (live in listOf(0, 70)) world {
            server.post(TEAM, BOB, "written"); repeat(120) { server.said(TEAM, BOB, "$it") }; start(); wait(); assertEquals(1L, account.chat(TEAM).first()?.newest?.id)
            repeat(live) { server.said(TEAM, BOB, "${120 + it}") }; wait(); assertEquals("written", if (live == 0) texts(TEAM).single() else account.chat(TEAM).first()?.newest?.message)
            val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(); repeat(5) { account.older(TEAM, lines(TEAM, 500)) }; watching.cancel()
            assertEquals(listOf("written") + List(120 + live) { "$it" }, texts(TEAM, 500)); assertTrue(lines(TEAM, 500).complete); assertEquals(1, unread())
        }
    }

    @Test fun `a chat that is taken and given back while it waits to be read misses nothing`() = world {
        val others = (20L..26).onEach { server.chat(it, "$it") }; server.post(TEAM, BOB, "before"); start(); wait(); away()
        for (chat in others + TEAM) server.post(chat, BOB, "while away"); server.removeAndAdd(TEAM)
        // The chats' answers take long, those about the account and the list don't.
        val chats = ArrayList<() -> Unit>(); var last: RpcCall? = null; server.refuse = { last = it; null }; server.later = { if (last?.getUpdates?.bucket?.chat != null) chats += it else it() }
        back(1); server.post(TEAM, BOB, "after"); wait(1); server.later = { it() }; chats.forEach { it() }; wait(); assertEquals("after", account.chat(TEAM).first()?.newest?.message)
    }

    @Test fun `the messages of a chat are asked for once when its changes are still on their way`() = world {
        start(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(); away(); server.post(TEAM, BOB, "x"); slow(Method.GET_UPDATES, 300); server.calls.clear(); back()
        assertEquals(listOf("x"), texts(TEAM)); assertEquals(1, server.calls.count { it == Method.GET_CHAT_HISTORY }); watching.cancel()
    }

    @Test fun `an open chat is whole again after everything was read anew`() = world {
        repeat(80) { server.post(TEAM, BOB, "$it") }; val watching = test.backgroundScope.launch { account.watch(TEAM) }; start(); wait(); assertEquals((30..79).map { "$it" }, texts(TEAM, 100))
        away(); server.longest = 5; repeat(30) { server.openElsewhere(TEAM, it % 2 == 1); server.post(TEAM, BOB, "${80 + it}") }; back(); assertEquals((10..109).map { "$it" }, texts(TEAM, 100)); watching.cancel()
    }

    @Test fun `a thread that we are taken out of goes, and comes back when we are added again`() {
        // It is in a chat of others, so nothing names it as a chat that we left or joined.
        for (away in listOf(false, true)) world {
            server.chat(12, "Thread", parent = 900); server.chat(13, "In it", parent = 12); server.post(12, BOB, "one"); server.post(13, BOB, "ours"); start(); wait(); if (away) away()
            server.takeOut(12); if (away) back(); wait(); assertEquals(setOf(TEAM, 13), ids().toSet()); if (away) away()
            server.putBack(12); if (away) back(); wait(); server.post(12, BOB, "two"); wait(); assertEquals(server.kept(), ids().toSet()); assertEquals("two", account.chat(12).first()?.newest?.message)
            kill(); start(); wait(); server.post(13, BOB, "still"); wait(); assertEquals("still", account.chat(13).first()?.newest?.message)
        }
    }

    @Test fun `a thread in one that we are taken out of stays, whatever else is being looked for`() = world {
        // We were added to another chat at the same time. The phone still looks for that one when the server says that the first one isn't ours.
        server.chat(12, "Thread", parent = 900); server.chat(13, "In it", parent = 12); server.post(13, BOB, "ours"); start(); wait()
        var late = 0L; server.refuse = { late = if (it.getUpdates?.bucket?.chat != null) 1_000 else if (it.method == Method.GET_CHATS) 3_000 else 0; null }
        server.later = { answer -> val wait = late; if (wait > 0) test.backgroundScope.launch { delay(wait); answer() } else answer() }; away(); server.takeOut(12); server.chat(30, "New", open = false); server.add(30); back(20); assertEquals(setOf(TEAM, 13), ids().toSet()); kill(); start(); wait(); assertEquals(setOf(TEAM, 13), ids().toSet())
    }

    @Test fun `an old refusal doesn't take away a thread that was given back since`() = world {
        server.chat(12, "Thread", parent = 900); server.post(12, BOB, "one"); start(); wait()
        var held = false; server.refuse = { held = it.getUpdates?.bucket?.chat != null; null }; server.later = { answer -> if (held) test.backgroundScope.launch { delay(2_000); answer() } else answer() }
        server.takeOut(12); wait(1); server.putBack(12); wait(20); assertEquals(setOf(TEAM, 12), ids().toSet())
    }

    @Test fun `an old answer doesn't keep a thread that we were taken out of since`() = world {
        // It is being read when we are taken out, and what we may do comes with the account's changes before that answer does.
        server.chat(12, "Thread", parent = 900); server.post(12, BOB, "one"); start(); wait()
        var held = false; server.refuse = { held = it.getUpdates?.bucket?.chat != null; null }; server.later = { answer -> if (held) test.backgroundScope.launch { delay(3_000); answer() } else answer() }
        server.pushing = false; server.post(12, BOB, "two"); server.pushing = true; server.post(12, BOB, "three"); wait(1)
        server.pushing = false; server.takeOut(12); server.pushing = true; server.openElsewhere(TEAM); wait(20); assertEquals(setOf(TEAM), ids().toSet())
    }

    @Test fun `a direct chat that was cleared while everything is read first keeps what was written since`() = world {
        server.chat(30, "", with = person(30, "Dee")); server.post(30, 30, "old"); slow(Method.GET_ME, 2_000); start(); wait(1)
        server.clear(30); server.post(30, 30, "new"); wait(20)
        val chat = account.chat(30).first()!!; assertEquals("new", chat.newest?.message); assertEquals(1, chat.dialog.unread_count); assertEquals(listOf("new"), texts(30))
    }

    @Test fun `what was deleted from a direct chat while everything is read first is gone here too`() = world {
        server.chat(30, "", with = person(30, "Dee")); server.post(30, 30, "kept"); val last = server.post(30, 30, "gone"); slow(Method.GET_CHATS, 2_000); start(); wait(1)
        server.delete(30, last.id); wait(20); val chat = account.chat(30).first()!!; assertEquals("kept", chat.newest?.message); assertEquals(1, chat.dialog.unread_count)
    }

    @Test fun `what has no number isn't lost while everything is read anew`() = world {
        repeat(3) { server.post(TEAM, BOB, "$it") }; server.chat(20, "Two", space = 5); start(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait()
        slow(Method.GET_CHATS, 2_000); server.deleteSpace(5); wait(1); server.react(TEAM, 1, BOB, "+"); wait(); assertEquals(1, lines(TEAM).lines.last().message.reactions?.reactions?.size); watching.cancel()
    }

    @Test fun `everything is read once after a connection that ended in the middle of it`() = world {
        server.chat(20, "Two", space = 5); server.chat(21, "Three"); start(); wait(); away(); server.deleteSpace(5); server.loseAnswerTo = Method.GET_ME
        // On the next connection a change comes before anything was asked.
        server.onOpen = { if (server.calls.contains(Method.GET_ME)) { server.onOpen = {}; server.calls.clear(); server.openElsewhere(21, false) } }
        server.calls.clear(); back(30); assertEquals(1, server.calls.count { it == Method.GET_ME }); assertEquals(server.kept(), ids().toSet())
    }

    @Test fun `a message that went with those before a day is gone here too`() = world {
        // Written in the last half of a second, the server says it was the next one, and deletes it with those before that.
        start(); wait(); server.post(TEAM, BOB, "kept?"); delay(700); val late = server.post(TEAM, BOB, "late"); delay(20_000); server.clear(TEAM, before = late.date); wait()
        assertEquals(server.messages(TEAM).map { it.second }, texts(TEAM)); assertEquals(server.newest(TEAM), account.chat(TEAM).first()?.newest?.id); assertEquals(server.unread(TEAM), unread())
    }

    @Test fun `what is newer than those before a day stays when one of them is in doubt`() = world {
        repeat(5) { server.post(TEAM, BOB, "$it") }; start(); wait(); delay(700); val late = server.post(TEAM, BOB, "late"); delay(20_000); repeat(70) { server.post(TEAM, BOB, "n$it") }; server.readElsewhere(TEAM, null)
        val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(); while (!lines(TEAM, 500).complete) account.older(TEAM, lines(TEAM, 500)); watching.cancel(); kill(); start(); wait()
        server.calls.clear(); server.clear(TEAM, before = late.date); wait(); assertEquals(List(70) { "n$it" }, texts(TEAM, 500)); assertEquals(0, server.calls.count { it == Method.GET_CHAT })
        while (!lines(TEAM, 500).complete) account.older(TEAM, lines(TEAM, 500)); assertEquals(server.messages(TEAM).map { it.second }, texts(TEAM, 500))
    }

    @Test fun `the list shows what was written before a long call`() = world {
        val old = server.post(TEAM, BOB, "old"); val last = server.post(TEAM, BOB, "last"); repeat(150) { server.said(TEAM, BOB, "$it") }; start(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait()
        server.delete(TEAM, last.id); wait(); assertEquals("old", account.chat(TEAM).first()?.newest?.message)
        // It doesn't say that what is between is here as well.
        assertTrue(lines(TEAM, 500).from!! > old.id); while (!lines(TEAM, 500).complete) account.older(TEAM, lines(TEAM, 500)); assertEquals(listOf("old") + List(150) { "$it" }, texts(TEAM, 500)); watching.cancel()
    }

    @Test fun `a thread that was moved out of a space stays when the space goes`() {
        // Away or not: nobody says that the thread in it went along.
        for (away in listOf(true, false)) world {
            server.chat(12, "Moved", space = 5); server.chat(13, "In it", space = 5, parent = 12); server.chat(14, "Stays", space = 5); start(); wait(); away()
            server.move(12, null); if (!away) back(); server.deleteSpace(5); if (away) back(); wait()
            assertEquals(server.kept(), ids().toSet()); server.post(13, BOB, "still here"); wait(); assertEquals("still here", account.chat(13).first()?.newest?.message); away()
        }
    }

    @Test fun `a direct chat that is opened for us without a number is in the list`() = world {
        server.chat(21, "", with = person(3, "Carol"), open = false); start(); wait(); assertEquals(setOf(TEAM), ids().toSet()); server.announce(21, made = false); wait(); assertEquals(server.kept(), ids().toSet())
    }

    @Test fun `an empty direct chat that the server says was made is in the list`() = world {
        start(); wait(); server.chat(21, "", with = person(3, "Carol")); server.announce(21); wait(); assertEquals(server.kept(), ids().toSet())
    }

    @Test fun `a chat that was archived or read elsewhere while it was fetched is that here too`() {
        for (carol in listOf(null, person(3, "Carol"))) for (change in listOf<World.() -> Unit>({ server.archiveElsewhere(21) }, { server.readElsewhere(21) })) world {
            start(); wait(); val chat = ArrayList<() -> Unit>(); val list = ArrayList<() -> Unit>()
            server.later = { when (server.calls.last()) { Method.GET_CHAT -> chat += it; Method.GET_CHATS -> list += it; else -> it() } }
            server.chat(21, "", with = carol); server.post(21, 3, "hi"); if (carol == null) { server.add(21); test.backgroundScope.launch { account.watch(21) } }; wait(1); change(); wait(1)
            server.later = { it() }; chat.forEach { it() }; wait(1); list.forEach { it() }; wait(); assertEquals(server.kept(), ids().toSet()); assertEquals(server.unread(21), unread(21))
        }
    }

    @Test fun `what comes while an answer that brings nothing is on its way isn't forgotten`() = world {
        server.chat(20, "Two", open = false); start(); wait()
        // Whether that is a change of the chat or of the account can't be told, so both are looked at.
        val release = hold(Method.GET_UPDATES) { it == null }; server.joinedBy(TEAM, 3); delay(50); server.openElsewhere(20); delay(50); release(); wait(); assertEquals(server.kept(), ids().toSet())
        // The same when what comes doesn't say what it is, and when it is the second time.
        val again = hold(Method.GET_UPDATES) { it == null }; server.joinedBy(TEAM, 4); delay(50); server.pushing = false; server.openElsewhere(20, false); server.pushing = true; server.joinedBy(TEAM, 5); delay(50); again(); wait(); assertEquals(server.kept(), ids().toSet())
    }

    @Test fun `chats that nobody opened are left alone also while the list is looked through`() = world {
        start(); wait(); val others = (100L..140).onEach { server.chat(it, "Public", open = false) }
        server.refuse = { if (it.method == Method.GET_CHATS) RpcError.Code.INTERNAL_ERROR else null }; server.chat(500, "New"); server.add(500); wait(1); kill(); server.refuse = { null }
        others.forEach { server.post(it, BOB, "x") }; server.calls.clear(); start(); wait(); assertEquals(server.kept(), ids().toSet()); assertEquals(0, server.calls.count { it == Method.GET_CHAT })
    }

    @Test fun `a chat in which nothing counts as its newest message still has older ones`() = world {
        server.post(TEAM, BOB, "gone"); repeat(60) { server.note(TEAM, "$it") }; server.delete(TEAM, 1); start(); wait()
        val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(); watching.cancel(); assertEquals(false, lines(TEAM).complete)
        account.older(TEAM, lines(TEAM, 100)); assertEquals(List(60) { "$it" }, texts(TEAM, 100)); assertTrue(lines(TEAM, 100).complete)
        // The same when the chat is read whole, which brings a hundred.
        server.chat(20, "Two", open = false); repeat(120) { server.note(20, "$it") }; val other = test.backgroundScope.launch { account.watch(20) }; wait(); other.cancel(); assertEquals(false, lines(20, 200).complete)
    }

    @Test fun `the first message of a chat shows without a connection`() = world {
        start(); wait(); server.post(TEAM, BOB, "first"); wait(); away(); assertEquals(listOf("first"), texts(TEAM))
    }

    @Test fun `a late answer about a thread doesn't bring back the chat it is in`() {
        for (away in listOf<World.() -> Unit>({ server.openElsewhere(20, false) }, { server.archiveElsewhere(20) })) world {
            server.chat(20, "Two"); server.chat(22, "Thread", parent = 20); start(); wait(); server.pushing = false; server.post(22, BOB, "a"); server.pushing = true
            var held: (() -> Unit)? = null; server.later = { if (server.calls.last() == Method.GET_UPDATES && held == null) held = it else it() }
            server.post(22, BOB, "b"); wait(1); away(); wait(1); held!!(); wait(); assertEquals(setOf(TEAM, 22), ids().toSet()); assertEquals(listOf("a", "b"), texts(22))
        }
    }

    @Test fun `what is deleted of the messages we don't have is counted by the server`() = world {
        server.post(TEAM, BOB, "a"); server.post(TEAM, 1, "from my other device"); server.note(TEAM, "named"); server.post(TEAM, BOB, "b"); server.post(TEAM, BOB, "c"); start(); wait(); assertEquals(3, unread())
        server.delete(TEAM, 2); server.delete(TEAM, 3); wait(); assertEquals(3, unread()); server.delete(TEAM, 1); wait(); assertEquals(2, unread())
        // What was read already counts for nothing: no need to ask.
        server.post(TEAM, BOB, "d"); wait(); server.readElsewhere(TEAM); wait(); server.calls.clear(); server.delete(TEAM, 4); wait(); assertEquals(0, unread()); assertEquals(emptyList(), server.calls.toList())
    }

    @Test fun `a direct chat is read under the person's name`() = world {
        server.chat(21, "", with = person(BOB, "Bob")); server.post(21, BOB, "hi"); start(); wait(); account.read(21, 1); assertEquals(BOB, server.readAs?.user?.user_id); assertEquals(0, unread(21))
        server.post(TEAM, BOB, "x"); wait(); account.read(TEAM, 1); assertEquals(TEAM, server.readAs?.chat?.chat_id)
    }

    /** With real threads. SQLite takes the whole process down when it is closed under a reader. */
    @Test fun `closing while the screens read`() = runBlocking(Dispatchers.Default) {
        val chats = List(1_500) { Chat(id = it + 1L, title = "Chat $it", seq = 1, last_msg_id = 1, peer_id = Peer(chat = PeerChat(it + 1L))) }
        val page = GetChatsResult(chats.map { Dialog(peer = it.peer_id, chat_id = it.id, open_ = true) }, chats, messages = chats.map { Message(id = 1, chat_id = it.id, message = "x") })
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
