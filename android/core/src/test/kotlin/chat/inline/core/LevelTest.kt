package chat.inline.core

import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Link
import chat.inline.fixtures.person
import chat.inline.protocol.MessageActionResponseUi
import chat.inline.protocol.MessageActionToast
import chat.inline.protocol.Method
import chat.inline.protocol.RpcError
import chat.inline.protocol.UserProfilePhoto
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What a second look found: words that were out of date, work that was done twice, and what a lost connection took along. */
class LevelTest {
    @Test fun `a phone that slept for an hour has a new connection at once`() = world {
        fun opened() = server.calls.count { it == Method.GET_UPDATES_STATE }
        start(); wait(); val before = opened()
        // Awake again a moment later: the old one is fine.
        conditions.value = Conditions(1, false); delay(2_000); conditions.value = Conditions(1, true); wait(1); assertEquals(before, opened())
        conditions.value = Conditions(1, false); delay(2_000); slept += 3_600_000; conditions.value = Conditions(1, true); wait(1); assertEquals(before + 1, opened()); assertEquals(Link.Online, account.link.value)
    }

    @Test fun `the first look at a long list goes on where the connection was lost`() = world {
        repeat(200) { server.chat(100L + it, "Chat $it"); server.post(100L + it, BOB, "hi") }
        // No connection lives long enough for more than one of its parts.
        server.later = { answer -> if (server.calls.last() == Method.GET_CHATS) test.backgroundScope.launch { delay(1_000); answer() } else answer() }
        start(); repeat(6) { round -> delay(1_500); conditions.value = Conditions(null, true); if (round == 1) { server.post(100, BOB, "meanwhile"); server.chat(400, "New"); server.openElsewhere(400, true) }; delay(500); conditions.value = Conditions(1, true) }
        assertTrue(account.chats.first().size > 200); wait(20); assertEquals(202, account.chats.first().size)
        assertEquals("meanwhile", account.chat(100).first()?.newest?.message); assertEquals(server.kept(), ids().toSet()); assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `a button's answer that came while there was no connection is heard`() = world {
        val ask = server.post(TEAM, BOB, "Shall I?").id; start(); wait(); server.onPress = { _, _ -> server.pushing = false; MessageActionResponseUi(toast = MessageActionToast("done")) }
        // The press is answered, but what the bot says is said while nobody listens.
        val said = test.backgroundScope.async { account.press(TEAM, ask, "yes") }; wait(1); server.pushing = true; assertTrue(said.isActive); away(); back(); assertEquals("done", said.await()?.toast?.text)
    }

    @Test fun `a pin that was missed shows in the open chat`() = world {
        val hi = server.post(TEAM, BOB, "hi").id; start(); wait(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait(); assertEquals(emptyList(), account.pins.value[TEAM].orEmpty())
        // A gap: nobody hears of this one until the next change.
        server.pushing = false; server.pinMessage(TEAM, hi); server.pushing = true; server.post(TEAM, BOB, "next"); wait(); assertEquals(listOf(hi), account.pins.value[TEAM]); watching.cancel()
    }

    @Test fun `what is quoted is never older than what the server says`() = world {
        val first = server.post(TEAM, BOB, "wrong").id; val second = server.post(TEAM, BOB, "secret").id; repeat(5) { server.post(TEAM, BOB, "$it") }; start(); wait(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait()
        assertEquals("wrong", account.quoted(TEAM, setOf(first))[first]?.message); watching.cancel(); wait()
        away(); server.longest = 3; server.edit(TEAM, first, "right"); server.delete(TEAM, second); repeat(120) { server.post(TEAM, BOB, "more $it") }; back()
        account.quoted(TEAM, setOf(first, second)); wait(); val now = account.quoted(TEAM, setOf(first, second)); assertEquals("right", now[first]?.message); assertTrue(second in now); assertNull(now[second])
    }

    @Test fun `a quote from far back changes with its message`() = world {
        val old = server.post(TEAM, BOB, "old").id; val gone = server.post(TEAM, BOB, "gone").id; repeat(3) { server.post(TEAM, BOB, "$it") }; start(); wait()
        account.quoted(TEAM, setOf(old, gone)); wait(); assertEquals(listOf("old", "gone"), account.quoted(TEAM, setOf(old, gone)).values.map { it?.message }); val before = account.people.value
        server.edit(TEAM, old, "new"); server.delete(TEAM, gone); wait(); assertTrue(account.people.value > before); account.quoted(TEAM, setOf(old, gone)); wait()
        val now = account.quoted(TEAM, setOf(old, gone)); assertEquals("new", now[old]?.message); assertNull(now[gone])
    }

    @Test fun `what couldn't be sent goes with a chat that was deleted`() = world {
        server.chat(20, "Thread", parent = TEAM); start(); wait(); server.refuse = { RpcError.Code.BAD_REQUEST.takeIf { _ -> it.method == Method.SEND_MESSAGE } }
        account.send(20, "never"); account.send(TEAM, "neither"); wait(); assertEquals(2, store.outgoing().size); server.refuse = { null }; server.deleteThread(20); wait(); assertEquals(1, store.outgoing().size)
    }

    @Test fun `the new address of a photo is no news`() = world {
        val bob = person(BOB, "Bob"); fun photo(at: Int) = bob.copy(profile_photo = UserProfilePhoto(cdn_url = "https://x/$at", file_unique_id = "p"), min = true)
        server.post(TEAM, BOB, "hi"); start(); wait(); store.put(listOf(photo(1))); val before = account.people.value; var lists = 0; test.backgroundScope.launch { store.list().collect { lists++ } }; wait(1); val had = lists
        store.put(listOf(photo(2))); wait(1); assertEquals(before, account.people.value); assertEquals(had, lists); assertEquals("https://x/2", store.users(setOf(BOB))[BOB]?.profile_photo?.cdn_url)
        store.put(listOf(photo(2).copy(first_name = "Bobby"))); wait(1); assertTrue(account.people.value > before); assertTrue(lists > had); assertNotNull(account.chats.first().single())
    }
}
