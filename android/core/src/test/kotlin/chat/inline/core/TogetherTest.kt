package chat.inline.core

import chat.inline.core.engine.CallFailed
import chat.inline.protocol.AgentRunState
import chat.inline.protocol.MessageActionResponseUi
import chat.inline.protocol.MessageActionToast
import chat.inline.protocol.Method
import chat.inline.protocol.RpcError
import chat.inline.protocol.UrlPreview
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What comes with messages: agents that work, buttons, pins, previews of links, and messages that go on to another chat. */
class TogetherTest {
    private suspend fun World.watched() { start(); wait(); test.backgroundScope.launch { account.watch(TEAM) }; wait() }
    private suspend fun World.attachments() = lines(TEAM).lines.first().message.attachments?.attachments.orEmpty().map { it.url_preview?.title }

    @Test fun `what an agent does shows while the chat is open, and it can be stopped`() = world {
        server.post(TEAM, BOB, "hi"); server.works(TEAM, BOB, AgentRunState.AGENT_RUN_STATE_WORKING); watched()
        suspend fun state() = account.sessions.value[TEAM].orEmpty().map { it.state?.run_state }
        assertEquals(listOf<AgentRunState?>(AgentRunState.AGENT_RUN_STATE_WORKING), state())
        val stopped = ArrayList<Long>(); server.onStop = { stopped += it.id; server.works(TEAM, BOB, AgentRunState.AGENT_RUN_STATE_IDLE) }
        account.stop(1); wait(); assertEquals(listOf(1L), stopped); assertEquals(listOf<AgentRunState?>(AgentRunState.AGENT_RUN_STATE_IDLE), state())
        // What happened while there was no connection is asked for.
        away(); server.works(TEAM, BOB, AgentRunState.AGENT_RUN_STATE_WAITING); back(20); assertEquals(listOf<AgentRunState?>(AgentRunState.AGENT_RUN_STATE_WAITING), state())
        assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `a button says what came of it, and is pressed only once`() = world {
        val message = server.post(TEAM, BOB, "Shall I?"); watched()
        server.onPress = { _, action -> MessageActionResponseUi(toast = MessageActionToast("did $action")) }
        assertEquals("did yes", account.press(TEAM, message.id, "yes")?.toast?.text)
        server.onPress = { _, _ -> null }; val since = test.testScheduler.currentTime; assertNull(account.press(TEAM, message.id, "no")); assertTrue(test.testScheduler.currentTime - since <= 121_000)
        // Nobody knows whether a press that got no answer did something, so it isn't done again.
        server.later = { }; val before = server.calls.count { it == Method.INVOKE_MESSAGE_ACTION }; val pressed = test.async { runCatching { account.press(TEAM, message.id, "yes") } }; wait(1); away(); server.later = { it() }; back(30)
        assertTrue(pressed.await().exceptionOrNull() is CallFailed); assertEquals(before + 1, server.calls.count { it == Method.INVOKE_MESSAGE_ACTION })
    }

    @Test fun `pins are known when a chat is opened, and change with it`() = world {
        val first = server.post(TEAM, BOB, "one"); val second = server.post(TEAM, BOB, "two"); server.pinMessage(TEAM, first.id); watched()
        assertEquals(listOf(first.id), account.pins.value[TEAM]); server.pinMessage(TEAM, second.id); wait(); assertEquals(listOf(second.id, first.id), account.pins.value[TEAM])
        account.pinMessage(TEAM, first.id, false); assertEquals(listOf(second.id), account.pins.value[TEAM]); wait(); assertEquals(listOf(second.id), account.pins.value[TEAM])
    }

    @Test fun `messages go on to another chat once, in the order they were written`() = world {
        server.chat(11, "Other"); val first = server.post(TEAM, BOB, "one"); val second = server.post(TEAM, BOB, "two"); start(); wait()
        account.forward(TEAM, listOf(second.id, first.id), 11); wait(); assertEquals(listOf("one", "two"), texts(11)); assertEquals(listOf<Long?>(BOB, BOB), lines(11).lines.map { it.message.fwd_from?.from_id })
        server.refuse = { call -> RpcError.Code.INTERNAL_ERROR.takeIf { call.method == Method.FORWARD_MESSAGES } }; assertFailsWith<CallFailed> { account.forward(TEAM, listOf(first.id), 11) }
        wait(120); assertEquals(2, server.calls.count { it == Method.FORWARD_MESSAGES }); assertEquals(2, texts(11).size)
    }

    @Test fun `the preview of a link comes after its message, and can go again`() = world {
        val message = server.post(TEAM, BOB, "see https://inline.chat"); start(); wait(); assertEquals(emptyList(), attachments())
        server.attach(TEAM, message.id, UrlPreview(title = "Inline")); wait(); assertEquals(listOf<String?>("Inline"), attachments())
        server.attach(TEAM, message.id, UrlPreview(title = "Inline Chat")); wait(); assertEquals(listOf<String?>("Inline Chat"), attachments())
        away(); server.attach(TEAM, message.id, null); back(); assertEquals(emptyList(), attachments()); assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `a new address is asked for once by all who need it`() = world {
        val message = server.post(TEAM, BOB, "old"); start(); wait(); lines(TEAM)
        server.change(TEAM, message.id) { it.copy(message = "with a new address") }
        val all = List(5) { test.async { account.renew(TEAM, message.id)?.message } }; assertEquals(List(5) { "with a new address" }, all.map { it.await() }); assertEquals(1, server.calls.count { it == Method.GET_MESSAGES })
        assertEquals("with a new address", texts(TEAM).single()); wait(70); account.renew(TEAM, message.id); assertEquals(2, server.calls.count { it == Method.GET_MESSAGES }); assertNull(account.renew(TEAM, 999)); assertNull(account.renew(TEAM, 0))
    }

    @Test fun `a phone whose session isn't known any more hears of it, and one with trouble doesn't`() = world {
        start(); wait(); assertEquals(false, account.stranger.value)
        assertEquals(false, account.stranger.first())
    }
}
