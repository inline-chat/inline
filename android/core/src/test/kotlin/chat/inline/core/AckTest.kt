package chat.inline.core

import chat.inline.core.data.acks
import chat.inline.fixtures.person
import chat.inline.protocol.BotCommand
import chat.inline.protocol.InputMedia
import chat.inline.protocol.MessageActionResponseUi
import chat.inline.protocol.MessageActionToast
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.MessageFormSubmission
import chat.inline.protocol.MessageFormValue
import chat.inline.protocol.MessageSendMode
import chat.inline.protocol.Method
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Who has seen to a message, and the other small things that people do with messages and bots. */
class AckTest {
    private suspend fun World.watched() { start(); wait(); test.backgroundScope.launch { account.watch(TEAM) }; wait() }
    private suspend fun World.seen(message: Long) = lines(TEAM).lines.single { it.message.id == message }.message.acks.map { it.user_id }

    @Test fun `it shows at once, and is what the server has`() = world {
        val hi = server.post(TEAM, BOB, "hi").id; watched()
        server.later = { answer -> test.backgroundScope.launch { delay(3_000); answer() } }
        test.backgroundScope.launch { account.ack(TEAM, hi, true) }; delay(10); assertEquals(listOf(1L), seen(hi)); assertEquals(setOf(1L), server.acks(TEAM, hi)); wait(12); server.later = { it() }; assertEquals(listOf(1L), seen(hi))
        account.ack(TEAM, hi, false); assertEquals(emptyList(), seen(hi)); assertEquals(emptySet(), server.acks(TEAM, hi)); wait(); assertEquals(emptyList(), seen(hi)); assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `on and off and on again quickly is on`() = world {
        val hi = server.post(TEAM, BOB, "hi").id; watched(); server.later = { answer -> test.backgroundScope.launch { delay(400); answer() } }
        for (on in listOf(true, false, true)) { test.backgroundScope.launch { account.ack(TEAM, hi, on) }; delay(50); assertEquals(if (on) listOf(1L) else emptyList(), seen(hi)) }
        wait(10); assertEquals(setOf(1L), server.acks(TEAM, hi)); assertEquals(listOf(1L), seen(hi))
    }

    @Test fun `what another device did a moment ago is no reason to do nothing`() = world {
        val hi = server.post(TEAM, BOB, "hi").id; watched(); server.pushing = false; server.ack(TEAM, hi, 1); server.ack(TEAM, hi, 1, on = false); server.pushing = true
        account.ack(TEAM, hi, true); assertEquals(setOf(1L), server.acks(TEAM, hi)); wait(); assertEquals(listOf(1L), seen(hi))
    }

    @Test fun `those of others come with the messages, live, and after a time without a connection`() = world {
        server.person(person(3, "Cem")); val old = server.post(TEAM, BOB, "old").id; server.acked(TEAM, old, BOB, 3); val hi = server.post(TEAM, BOB, "hi").id; watched()
        assertEquals(listOf(BOB, 3L), seen(old)); assertEquals(setOf("Bob", "Cem"), account.users(setOf(BOB, 3)).values.map { it.first_name }.toSet())
        server.ack(TEAM, hi, 3); wait(); assertEquals(listOf(3L), seen(hi))
        away(); server.ack(TEAM, hi, BOB); server.ack(TEAM, old, 3, on = false); back(); assertEquals(listOf(3L, BOB), seen(hi)); assertEquals(listOf(BOB), seen(old))
        // Nothing of it is lost when the app starts again, with or without a connection.
        kill(); conditions.value = conditions.value.copy(network = null); start(); wait(); assertEquals(listOf(3L, BOB), seen(hi))
    }

    @Test fun `an edit says nothing about it, and neither does the list`() = world {
        val hi = server.post(TEAM, BOB, "hi").id; watched(); server.ack(TEAM, hi, BOB); wait(); server.edit(TEAM, hi, "hello"); wait()
        assertEquals("hello", texts(TEAM).single()); assertEquals(listOf(BOB), seen(hi))
        // Too much changed to have it one by one, so the chat is read as a whole.
        away(); server.longest = 2; repeat(5) { server.edit(TEAM, hi, "hello $it") }; back(); assertEquals("hello 4", texts(TEAM).single()); assertEquals(listOf(BOB), seen(hi))
    }

    @Test fun `an old word on it doesn't undo a newer one`() = world {
        val hi = server.post(TEAM, BOB, "hi").id; watched(); var held: (() -> Unit)? = null; server.later = { if (server.calls.last() == Method.GET_CHAT_HISTORY && held == null) held = it else it() }
        // The page is on its way, and was put together before the ack.
        val again = test.backgroundScope.launch { account.watch(TEAM) }; wait(1); server.ack(TEAM, hi, BOB); wait(1); held!!(); wait(); assertEquals(listOf(BOB), seen(hi)); again.cancel()
    }

    @Test fun `what bots can be asked is known by chat`() = world {
        server.person(person(BOB, "Bob").copy(bot = true, username = "bob")); server.members[TEAM] = setOf(1, BOB); server.commands[BOB] = listOf(BotCommand("new", "Starts anew"), BotCommand("model", "Another model", args_hint = "[name]"))
        start(); wait(); assertNull(account.commands.value[TEAM]); account.askCommands(TEAM); assertEquals(listOf("new", "model"), account.commands.value[TEAM]!!.single().commands.map { it.command })
    }

    @Test fun `a form goes to the bot with what was filled in`() = world {
        val ask = server.post(TEAM, BOB, "Which one?").id; watched(); server.onPress = { _, action -> MessageActionResponseUi(toast = MessageActionToast("got $action")) }
        val filled = MessageFormSubmission(listOf(MessageFormValue("name", text = "Robin"), MessageFormValue("sure", toggle = false))); assertEquals("got setup", account.press(TEAM, ask, "setup", filled)?.toast?.text); assertEquals(filled, server.filled)
    }

    @Test fun `quietly, with someone mentioned, and a nudge`() = world {
        watched(); val bob = MessageEntities(listOf(MessageEntity(type = MessageEntity.Type.TYPE_MENTION, offset = 0, length = 3, mention = MessageEntity.MessageEntityMention(BOB))))
        account.send(TEAM, "Bob, look", mentions = bob, silent = true); account.send(TEAM, "loud"); account.nudge(TEAM); wait()
        assertEquals(listOf(MessageSendMode.MODE_SILENT, null, null), server.modes); assertEquals(listOf("Bob, look", "loud", "👋"), texts(TEAM)); val lines = lines(TEAM).lines.map { it.message }.reversed()
        assertEquals(bob, lines[0].entities); assertTrue(lines[2].media?.nudge != null)
    }
}
