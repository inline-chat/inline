package chat.inline.core

import chat.inline.core.engine.CallFailed
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Refusal
import chat.inline.fixtures.person
import chat.inline.protocol.DialogFollowMode
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.Method
import chat.inline.protocol.RpcError
import chat.inline.protocol.User
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What a person does with chats and messages: it shows at once, and is what the server has in the end. */
class ActionsTest {
    private suspend fun World.team() = account.chats.first().single { it.id == TEAM }
    /** Does it while the server takes its time, and looks at once and after. */
    private suspend fun <T> World.quickly(does: suspend () -> Unit, look: suspend () -> T): Pair<T, T> {
        server.later = { answer -> test.backgroundScope.launch { delay(3_000); answer() } }
        test.backgroundScope.launch { does() }; delay(10); val now = look(); wait(12); server.later = { it() }
        return now to look()
    }

    @Test fun `a chat is pinned, muted, followed, closed and archived at once`() = world {
        server.post(TEAM, BOB, "hi"); start(); wait()
        assertEquals(true to true, quickly({ account.pin(TEAM, true) }) { team().pinned }); assertEquals(true, server.dialog(TEAM).pinned)
        assertEquals(true to true, quickly({ account.mute(TEAM, true) }) { team().muted }); assertEquals(false to false, quickly({ account.mute(TEAM, false) }) { team().muted })
        assertEquals(DialogFollowMode.FOLLOWING to DialogFollowMode.FOLLOWING, quickly({ account.follow(TEAM, true) }) { team().dialog.follow_mode })
        // Closing takes the pin along, or it would stay at the top of the other lists.
        assertEquals((false to false) to (false to false), quickly({ account.open(TEAM, false) }) { team().open to team().pinned }); assertEquals(false, server.dialog(TEAM).pinned); assertEquals(emptySet(), server.kept())
        assertEquals(true to true, quickly({ account.open(TEAM, true) }) { team().open })
        assertEquals(true to true, quickly({ account.archive(TEAM, true) }) { team().archived }); assertEquals(true, server.dialog(TEAM).archived)
        assertEquals(false to false, quickly({ account.archive(TEAM, false) }) { team().archived })
        assertEquals(false to false, quickly({ account.read(TEAM) }) { team().unread }); assertEquals(true to true, quickly({ account.unread(TEAM) }) { team().unread }); assertEquals(false to false, quickly({ account.read(TEAM) }) { team().unread })
        assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `nothing jumps back between the answer and the stored change`() = world {
        server.post(TEAM, BOB, "hi"); start(); wait()
        val seen = ArrayList<Boolean>(); test.backgroundScope.launch { account.chats.map { it.single().pinned }.distinctUntilChanged().collect { seen += it } }; wait()
        repeat(20) { i -> account.pin(TEAM, i % 2 == 0); delay(i.toLong()) }; wait()
        assertEquals(List(21) { it % 2 == 1 }, seen)
    }

    @Test fun `who is mentioned by name still is while an edit is on its way`() = world {
        val hi = server.post(TEAM, 1, "@Mina Aro look"); start(); wait(); val names = MessageEntities(listOf(MessageEntity(type = MessageEntity.Type.TYPE_MENTION, offset = 0, length = 9, mention = MessageEntity.MessageEntityMention(8))))
        assertEquals(names, quickly({ account.edit(TEAM, hi.id, "@Mina Aro look now", names) }) { lines(TEAM).lines.single().message.entities }.first)
    }

    @Test fun `what the server doesn't want goes back`() = world {
        val hi = server.post(TEAM, BOB, "hi"); start(); wait()
        server.refuse = { call -> RpcError.Code.PEER_ID_INVALID.takeIf { call.method != Method.GET_CHAT_HISTORY } }
        val seen = ArrayList<Boolean>(); test.backgroundScope.launch { account.chats.collect { seen += it.single().archived } }; wait()
        assertFailsWith<Refusal> { account.archive(TEAM, true) }; assertFailsWith<Refusal> { account.delete(TEAM, setOf(hi.id)) }; wait()
        assertEquals(listOf(false, true, false), seen); assertEquals(listOf("hi"), texts(TEAM))
    }

    @Test fun `without a connection it is taken back after a minute`() = world {
        start(); wait(); away()
        var trouble: CallFailed? = null; test.backgroundScope.launch { try { account.pin(TEAM, true) } catch (failed: CallFailed) { trouble = failed } }; wait()
        assertTrue(team().pinned); assertNull(trouble); wait(70); assertFalse(team().pinned); assertTrue(trouble is ConnectionLost)
    }

    @Test fun `what is done one after the other reaches the server in that order`() = world {
        start(); wait(); val answers = ArrayList<() -> Unit>(); server.later = { answers += it }
        fun asked() = server.calls.count { it == Method.UPDATE_DIALOG_ORDER }
        test.backgroundScope.launch { account.pin(TEAM, true) }; wait(1); test.backgroundScope.launch { account.pin(TEAM, false) }; wait(1)
        // The second one shows at once, and is asked when the first has its answer.
        assertFalse(team().pinned); assertEquals(1, asked())
        server.later = { it() }; answers.toList().forEach { it() }; wait(); assertEquals(2, asked()); assertFalse(team().pinned); assertEquals(false, server.dialog(TEAM).pinned)
    }

    @Test fun `several without a connection are all taken back after a minute`() = world {
        start(); wait(); away(); val troubles = ArrayList<CallFailed>()
        repeat(3) { i -> test.backgroundScope.launch { try { account.pin(TEAM, i % 2 == 0) } catch (failed: CallFailed) { troubles += failed } } }
        wait(); assertTrue(team().pinned); wait(70); assertEquals(3, troubles.size); assertFalse(team().pinned)
    }

    @Test fun `what was thrown away without a connection isn't sent`() = world {
        start(); wait(); away(); account.send(TEAM, "no"); account.send(TEAM, "yes"); wait()
        account.discard(lines(TEAM).lines.single { it.message.message == "no" }.key); wait(90); back(10)
        assertEquals(listOf("yes"), server.messages(TEAM).map { it.second }); assertEquals(listOf("yes"), texts(TEAM))
    }

    @Test fun `whoever looks at a message sees what the server made of an edit`() = world {
        val mine = server.post(TEAM, server.me.id, "helo"); start(); wait(); test.backgroundScope.launch { account.watch(TEAM) }; wait()
        val seen = ArrayList<Long?>(); test.backgroundScope.launch { account.lines(TEAM, 50).collect { seen += it.lines.last().message.edit_date } }; wait(); assertNull(seen.last())
        account.edit(TEAM, mine.id, "hello"); wait(); assertTrue(seen.last() != null)
    }

    @Test fun `messages are edited, deleted and answered with an emoji at once`() = world {
        val mine = server.post(TEAM, server.me.id, "helo"); val hi = server.post(TEAM, BOB, "hi"); start(); wait(); test.backgroundScope.launch { account.watch(TEAM) }; wait()
        assertEquals(listOf("hello", "hi").let { it to it }, quickly({ account.edit(TEAM, mine.id, "hello") }) { texts(TEAM) })
        suspend fun reactions() = lines(TEAM).lines.first().message.reactions?.reactions.orEmpty().map { it.user_id to it.emoji }
        server.react(TEAM, hi.id, BOB, "👍"); wait()
        assertEquals(listOf(BOB to "👍", 1L to "👍").let { it to it }, quickly({ account.react(TEAM, hi.id, "👍", true) }) { reactions() })
        assertEquals(listOf(BOB to "👍").let { it to it }, quickly({ account.react(TEAM, hi.id, "👍", false) }) { reactions() })
        assertEquals(listOf("hello").let { it to it }, quickly({ account.delete(TEAM, setOf(hi.id)) }) { texts(TEAM) }); assertEquals(1, server.messages(TEAM).size); assertEquals("hello", team().newest?.message)
    }

    @Test fun `a new thread is there when it opens, and goes again when nothing was done with it`() = world {
        server.space(5, "Work"); server.chat(20, "In it", space = 5); start(); wait()
        assertEquals(listOf("Work"), account.spaces.first().map { it.name })
        val one = account.create(space = 5); val new = account.chat(one).first()!!; assertTrue(new.open); assertEquals(5, new.chat.space_id); wait()
        account.send(one, "first"); wait(); account.tidy(one); assertEquals(listOf("first"), texts(one))
        val two = account.create(); test.backgroundScope.launch { account.watch(two) }; wait(); assertTrue(two in ids()); account.tidy(two); wait(); assertFalse(two in ids()); assertFalse(two in server.ours())
        val named = account.create(); test.backgroundScope.launch { account.watch(named) }; wait(); account.rename(named, "Plans", "🗓️"); account.tidy(named); assertEquals("Plans", account.chat(named).first()?.chat?.title); assertEquals("🗓️", server.emoji(named))
        account.rename(named, "Plans", ""); assertEquals(null to null, account.chat(named).first()?.chat?.emoji to server.emoji(named)?.ifEmpty { null })
        assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `a new thread stays when something is in it that isn't here yet`() = world {
        start(); wait(); val new = account.create(); test.backgroundScope.launch { account.watch(new) }; wait(); account.tidy(new) { true }; assertTrue(new in server.ours())
        away(); server.post(new, BOB, "hi"); val tidying = test.backgroundScope.launch { account.tidy(new) }; wait(); back(10)
        assertTrue(tidying.isCompleted); assertTrue(new in server.ours()); assertEquals(listOf("hi"), texts(new))
    }

    @Test fun `without a connection nobody says that a message is deleted`() = world {
        val old = server.post(TEAM, BOB, "old"); repeat(3) { server.post(TEAM, BOB, "line $it") }; start(); wait(); away()
        assertFailsWith<ConnectionLost> { account.reach(TEAM, old.id) }
    }

    @Test fun `one finds people and what was written, and gets there`() = world {
        repeat(700) { server.post(TEAM, BOB, "line $it") }; server.person(User(id = 7, first_name = "Niloofar")); start(); wait(); val watching = test.backgroundScope.launch { account.watch(TEAM) }; wait()
        assertEquals(listOf(7L), account.people("nil").map { it.id }); val direct = account.direct(7); assertEquals("Niloofar", account.chat(direct).first()?.person?.first_name); assertEquals(direct, account.direct(7))
        val found = account.messages("line 42").single { it.text == "line 42" }; assertEquals(TEAM, found.chat); assertEquals(listOf(0..6), found.marks)
        val far = account.reach(TEAM, found.message)!!; assertEquals("line 42", lines(TEAM, far).lines.last().message.message); server.delete(TEAM, found.message); wait(); assertNull(account.reach(TEAM, found.message)); watching.cancel()
    }

    @Test fun `what a message answers is found wherever it is`() = world {
        val old = server.post(TEAM, BOB, "long ago"); repeat(200) { server.post(TEAM, BOB, "line $it") }; val gone = server.post(TEAM, BOB, "gone"); server.delete(TEAM, gone.id); val new = server.post(TEAM, BOB, "new"); start(); wait(); test.backgroundScope.launch { account.watch(TEAM) }; wait()
        val all = setOf(old.id, gone.id, new.id); assertEquals(setOf(new.id), account.quoted(TEAM, all).keys); val before = account.people.value; wait()
        assertEquals(mapOf(old.id to "long ago", gone.id to null, new.id to "new"), account.quoted(TEAM, all).mapValues { it.value?.message }); assertTrue(account.people.value > before)
    }

    @Test fun `a thread under a message is made once`() = world {
        val hi = server.post(TEAM, BOB, "hi"); start(); wait(); test.backgroundScope.launch { account.watch(TEAM) }; wait()
        suspend fun message() = lines(TEAM).lines.single { it.message.id == hi.id }.message
        val thread = account.thread(TEAM, message()); wait(); assertEquals(TEAM, account.chat(thread).first()?.chat?.parent_chat_id); assertEquals(thread, message().replies?.chat_id); assertEquals(thread, account.thread(TEAM, message()))
        account.tidy(thread); assertTrue(thread in server.ours())
    }

    @Test fun `typing shows for a while and is never stored`() = world {
        server.chat(11, "", with = person(BOB, "Bob")); start(); wait(); val before = account.doing.value; assertTrue(before.isEmpty())
        server.types(TEAM, BOB); server.types(11, BOB); wait(1); assertEquals(setOf(TEAM, 11L), account.doing.value.keys); server.types(TEAM, BOB, on = false); wait(1); assertEquals(setOf(11L), account.doing.value.keys)
        wait(6); assertTrue(account.doing.value.isEmpty())
    }

    @Test fun `people come into a chat and leave it`() = world {
        server.person(person(3, "Carol")); server.members[TEAM] = setOf(1, BOB); start(); wait()
        assertEquals(listOf("You", "Bob"), account.askMembers(TEAM).map { it.person.first_name }); account.add(TEAM, 3); account.remove(TEAM, BOB); assertEquals(listOf(1L, 3L), account.askMembers(TEAM).map { it.person.id }); assertEquals(2, account.members(TEAM)?.size)
        account.rename("Mo", ""); assertEquals("Mo", account.self.first()?.first_name)
    }
}
