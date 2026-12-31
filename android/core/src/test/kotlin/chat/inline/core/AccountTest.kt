package chat.inline.core

import chat.inline.core.data.Sending
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Link
import chat.inline.fixtures.person
import chat.inline.protocol.Method
import chat.inline.protocol.RpcError
import chat.inline.protocol.User
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AccountTest {
    @Test fun `the first start brings the chat list and a chat`() = world {
        server.chat(11, "Bob", with = person(BOB, "Bob")); server.post(11, BOB, "hi"); server.post(TEAM, BOB, "one"); server.post(TEAM, BOB, "two")
        start(); wait()
        val chats = account.chats.first()
        assertEquals(listOf(11L, TEAM), chats.map { it.chat.id }.sortedDescending()); assertEquals("Bob", chats.single { it.chat.id == 11L }.person?.first_name)
        assertEquals("two", chats.single { it.chat.id == TEAM }.newest?.message); assertEquals(2, chats.single { it.chat.id == TEAM }.dialog.unread_count)
        assertEquals(listOf("two"), texts(TEAM))
        val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(); watching.cancel(); assertEquals(listOf("one", "two"), texts(TEAM)); assertTrue(lines(TEAM).complete)
    }

    @Test fun `new, edited and removed messages show up`() = world {
        start(); wait()
        val first = server.post(TEAM, BOB, "one"); server.post(TEAM, BOB, "two"); wait(); assertEquals(listOf("one", "two"), texts(TEAM))
        server.edit(TEAM, first.id, "one!"); server.delete(TEAM, 2); wait()
        assertEquals(listOf("one!"), texts(TEAM)); assertEquals("one!", account.chats.first().single().newest?.message)
    }

    @Test fun `a missed change is read before the next one counts`() = world {
        start(); wait()
        server.pushing = false; server.post(TEAM, BOB, "missed"); server.pushing = true; server.post(TEAM, BOB, "heard"); wait()
        assertEquals(listOf("missed", "heard"), texts(TEAM)); assertTrue(problems.isEmpty())
    }

    @Test fun `changes from the time without a connection come with the next one`() = world {
        start(); wait()
        conditions.value = Conditions(null, true); wait(); assertEquals(Link.Waiting, account.link.value)
        repeat(250) { server.post(TEAM, BOB, "$it") }
        conditions.value = Conditions(2, true); wait()
        assertEquals(List(250) { "$it" }, texts(TEAM, 1000)); assertEquals(250, account.chats.first().single().dialog.unread_count)
    }

    @Test fun `after too many changes the chat is read as it is now`() = world {
        start(); wait(); server.post(TEAM, BOB, "old"); wait()
        conditions.value = Conditions(null, true); wait()
        server.longest = 50; repeat(150) { server.post(TEAM, BOB, "$it") }; server.delete(TEAM, 1)
        conditions.value = Conditions(1, true); wait()
        assertEquals(List(100) { "${it + 50}" }, texts(TEAM, 1000))
        while (!lines(TEAM, 1000).complete) account.older(TEAM, lines(TEAM, 1000))
        assertEquals(List(150) { "$it" }, texts(TEAM, 1000))
    }

    @Test fun `whoever wrote in a chat gets a name`() = world {
        // The server names only those whose message the list shows.
        for (id in 3L..60L) { server.person(person(id, "P$id")); server.post(TEAM, id, "hi") }; server.post(TEAM, 99, "I deleted my account"); server.post(TEAM, BOB, "last"); start(); wait()
        val all = (2L..60L).toSet() + 99L; val before = account.people.value; assertEquals(setOf(BOB), account.users(all).keys)
        wait(); assertTrue(account.people.value > before); val now = account.users(all); assertEquals(listOf("Bob") + (3..60).map { "P$it" }, (2L..60L).map { now[it]?.first_name })
        // The server doesn't know this one, and isn't asked again. Until then nobody could say so.
        assertEquals("", now.getValue(99).first_name.orEmpty()); wait(); assertEquals(2, server.calls.count { it == Method.GET_USERS })
        val then = account.people.value; assertEquals(emptySet(), account.users(setOf(98)).keys); wait(); assertTrue(account.people.value > then); assertEquals(setOf(98L), account.users(setOf(98)).keys)
        away(); server.person(person(61, "New")); assertEquals(emptySet(), account.users(setOf(61)).keys); wait(60)
        // The screen hears of it, also when everyone who was asked for is known.
        val last = account.people.value; back(); assertTrue(account.people.value > last); assertEquals("New", account.users(setOf(61))[61]?.first_name)
    }

    @Test fun `someone who had no name yet gets one`() = world {
        // Invited, and not signed up at that time. Nobody tells us when they take a name.
        server.person(User(id = 70)); server.post(TEAM, 70, "x"); start(); wait(); assertEquals(emptySet(), account.users(setOf(70)).keys); wait(); assertEquals(setOf(70L), account.users(setOf(70)).keys)
        kill(); server.person(person(70, "Late")); start(); wait(); account.users(setOf(70)); wait(); assertEquals("Late", account.users(setOf(70))[70]?.first_name)
    }

    @Test fun `what isn't sent yet doesn't keep the others from getting a name`() = world {
        // Before the first connection the phone doesn't know who it belongs to, and the line has no writer.
        server.person(person(5, "Eve")); start(); wait(); account.users(setOf(0, 5)); wait(); assertEquals("Eve", account.users(setOf(0, 5))[5]?.first_name)
        val asked = server.calls.size; account.users(setOf(0, 5)); wait(); assertEquals(asked, server.calls.size)
    }

    @Test fun `a sent message keeps its place on screen until it is stored`() = world {
        start(); wait(); server.refuse = { if (it.method == Method.SEND_MESSAGE) RpcError.Code.INTERNAL_ERROR else null }
        account.send(TEAM, "mine"); wait(2)
        val waiting = lines(TEAM).lines.single(); assertEquals(Sending.OnItsWay, waiting.sending)
        server.refuse = { null }; wait()
        val sent = lines(TEAM).lines.single(); assertNull(sent.sending); assertEquals(waiting.key, sent.key); assertEquals("mine", sent.message.message); assertTrue(sent.message.id > 0)
    }

    @Test fun `the screen never shows a sent message twice or not at all`() = world {
        start(); wait(); val seen = ArrayList<List<String?>>()
        val watching = test.backgroundScope.launch { account.lines(TEAM, 50).collect { seen += it.lines.map { l -> l.message.message } } }
        wait(); account.send(TEAM, "mine"); wait(); watching.cancel()
        assertEquals(listOf(emptyList(), listOf("mine")), seen.distinct())
    }

    @Test fun `a lost answer does not send twice`() = world {
        start(); wait(); server.loseAnswerTo = Method.SEND_MESSAGE; account.send(TEAM, "once"); wait(20)
        assertEquals(2, server.calls.count { it == Method.SEND_MESSAGE }); assertEquals(listOf("once"), texts(TEAM)); assertNull(lines(TEAM).lines.single().sending)
    }

    @Test fun `a message written offline is sent after the app starts again`() = world {
        start(); wait(); conditions.value = Conditions(null, true); wait()
        account.send(TEAM, "a"); account.send(TEAM, "b"); wait(); kill()
        conditions.value = Conditions(1, true); start(); wait()
        assertEquals(setOf("a", "b"), texts(TEAM).toSet()); assertEquals(2, server.calls.count { it == Method.SEND_MESSAGE }); assertTrue(lines(TEAM).lines.all { it.sending == null })
    }

    @Test fun `a message is sent though its chat was left at once`() = world {
        start(); wait(); val screen = test.backgroundScope.launch(start = CoroutineStart.UNDISPATCHED) { account.send(TEAM, "bye") }; screen.cancel(); wait()
        assertEquals("bye", server.messages(TEAM).last().second)
    }

    @Test fun `a refused message can be tried again`() = world {
        start(); wait(); server.refuse = { if (it.method == Method.SEND_MESSAGE) RpcError.Code.BAD_REQUEST else null }
        assertEquals(emptySet(), account.stuck.first()); account.send(TEAM, "no"); wait(); assertEquals(Sending.Failed, lines(TEAM).lines.single().sending); assertEquals(setOf(TEAM), account.stuck.first())
        server.refuse = { null }; account.retry(lines(TEAM).lines.single().key); wait(); assertNull(lines(TEAM).lines.single().sending); assertEquals(emptySet(), account.stuck.first())
    }

    @Test fun `reading a chat clears its number here too`() = world {
        repeat(3) { server.post(TEAM, BOB, "$it") }; start(); wait()
        account.read(TEAM, 3); wait(); assertEquals(0, account.chats.first().single().dialog.unread_count)
        server.post(TEAM, BOB, "new"); wait(); assertEquals(1, account.chats.first().single().dialog.unread_count)
    }

    @Test fun `a chat we were removed from goes away`() = world {
        server.post(TEAM, BOB, "x"); server.chat(12, "Other"); start(); wait()
        server.removeFrom(TEAM); wait(); assertEquals(listOf(12L), account.chats.first().map { it.chat.id }); assertTrue(lines(TEAM).lines.isEmpty())
    }

    @Test fun `a chat from nowhere is read when its first message comes`() = world {
        start(); wait(); server.chat(13, "", with = person(BOB, "Bob"), open = false); server.post(13, BOB, "hello"); wait()
        assertEquals(listOf("hello"), texts(13)); assertTrue(account.chats.first().any { it.chat.id == 13L })
    }

    @Test fun `an ended session stops everything`() = world {
        start(); wait(); server.revoke(); wait(60); assertEquals(Link.Refused, account.link.value)
        val calls = server.calls.size; wait(600); assertEquals(calls, server.calls.size)
    }

    @Test fun `a silent connection is replaced`() = world {
        var opened = 0
        start { opened++; val pipe = server.open(); object : chat.inline.core.engine.Pipe by pipe { override fun send(message: chat.inline.protocol.ClientMessage) = if (message.ping != null) true else pipe.send(message) } }
        wait(); assertEquals(1, opened); wait(25); assertTrue(opened >= 2)
    }

    @Test fun `in the background the connection stays half a minute`() = world {
        start(); wait(); conditions.value = Conditions(1, false); wait(20); assertEquals(Link.Online, account.link.value)
        wait(15); assertEquals(Link.Waiting, account.link.value)
        server.post(TEAM, BOB, "meanwhile"); conditions.value = Conditions(1, true); wait(); assertEquals(listOf("meanwhile"), texts(TEAM))
    }

    @Test fun `what was written without a network goes out when nobody looks at the app`() = world {
        start(); wait(); away(); account.send(TEAM, "later"); conditions.value = Conditions(null, false); wait(60); assertTrue(account.waiting.first())
        // The app was left, so it doesn't connect by itself. Android lets it, for this.
        conditions.value = Conditions(1, false); wait(60); assertTrue(account.waiting.first()); assertEquals(Link.Waiting, account.link.value)
        conditions.value = Conditions(1, false, busy = true); wait(); assertFalse(account.waiting.first()); lines(TEAM).lines.single().let { assertEquals("later" to null, it.message.message to it.sending) }
        conditions.value = Conditions(1, false); wait(40); assertEquals(Link.Waiting, account.link.value)
    }

    @Test fun `an unreachable server is tried less and less often`() = world {
        var tries = 0; server.reachable = false
        start { tries++; server.open() }
        wait(10); val early = tries; wait(300); val later = tries - early
        assertTrue(early in 4..8, "$early"); assertTrue(later in 25..50, "$later")
        server.reachable = true; wait(12); assertEquals(Link.Online, account.link.value); assertFalse(account.chats.first().isEmpty())
    }

    @Test fun `a page from before a change does not bring back what the change removed`() = world {
        repeat(60) { server.post(TEAM, BOB, "$it") }; server.readElsewhere(TEAM); start(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait()
        var held: (() -> Unit)? = null; server.later = { if (server.calls.last() == Method.GET_CHAT_HISTORY && held == null) held = it else it() }
        test.backgroundScope.launch { account.older(TEAM, lines(TEAM, 100)) }; wait(1)
        server.delete(TEAM, 2); server.edit(TEAM, 3, "new"); wait(1); held!!(); wait()
        assertEquals(listOf("0", "new") + (3..59).map { "$it" }, texts(TEAM, 100)); watching.cancel()
    }

    @Test fun `what could not be read is looked for again on the next connection`() = world {
        start(); wait(); conditions.value = Conditions(null, true); wait(); server.post(TEAM, BOB, "x"); wait()
        server.refuse = { if (it.method == Method.GET_UPDATES) RpcError.Code.INTERNAL_ERROR else null }
        conditions.value = Conditions(1, true); wait(200); assertTrue(texts(TEAM).isEmpty())
        server.refuse = { null }; server.disconnect(); wait(); assertEquals(listOf("x"), texts(TEAM))
    }
}
