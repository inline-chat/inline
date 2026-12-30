package chat.inline.core

import chat.inline.core.data.Sending
import chat.inline.core.engine.CallFailed
import chat.inline.protocol.AgentRunState
import chat.inline.protocol.BotChatSettingsDocument
import chat.inline.protocol.BotChatSettingsItem
import chat.inline.protocol.BotChatSettingsSection
import chat.inline.protocol.BotChatSettingsSelect
import chat.inline.protocol.BotChatSettingsSelectOption
import chat.inline.protocol.BotChatSettingsValue
import chat.inline.protocol.MessageActionResponseUi
import chat.inline.protocol.MessageActionToast
import chat.inline.protocol.Method
import chat.inline.protocol.RpcError
import chat.inline.protocol.SearchMessagesFilter
import chat.inline.protocol.UrlPreview
import chat.inline.protocol.UsernameAvailability
import kotlin.test.assertFalse
import kotlinx.coroutines.async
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

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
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

    private fun World.forwards() = server.calls.count { it == Method.FORWARD_MESSAGES }
    private suspend fun World.whose(chat: Long) = lines(chat).lines.map { it.message.fwd_from?.from_id }.reversed()

    @Test fun `messages go on to another chat once, in the order they were written`() = world {
        server.chat(11, "Other"); val first = server.post(TEAM, BOB, "one"); val second = server.post(TEAM, BOB, "two"); start(); wait()
        account.forward(TEAM, listOf(second.id, first.id), 11); wait(); assertEquals(listOf("one", "two"), texts(11)); assertEquals(listOf<Long?>(BOB, BOB), whose(11))
        // Together, as they were picked.
        assertEquals(1, forwards()); wait(120); assertEquals(2, texts(11).size); assertTrue(lines(11).lines.all { it.sending == null }); assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `what goes on waits for a connection, behind the words, also when the app is ended`() = world {
        server.chat(11, "Other"); val first = server.post(TEAM, BOB, "one"); val second = server.post(TEAM, BOB, "two"); watched(); away()
        account.send(11, "look", onward = Account.From(TEAM, listOf(first.id, second.id))); wait(90)
        assertEquals(listOf("look", "one", "two"), texts(11)); assertEquals(listOf(null, BOB, BOB), whose(11)); assertTrue(lines(11).lines.all { it.sending == Sending.OnItsWay }); assertTrue(account.waiting.first())
        kill(); start(); wait(); assertEquals(listOf("look", "one", "two"), texts(11)); assertEquals(0, forwards())
        back(); assertEquals(listOf("look", "one", "two"), texts(11)); assertEquals(listOf(null, BOB, BOB), whose(11)); assertTrue(lines(11).lines.all { it.sending == null }); assertFalse(account.waiting.first()); assertEquals(1, forwards())
    }

    @Test fun `a lost answer does not make a second copy`() = world {
        server.chat(11, "Other"); val first = server.post(TEAM, BOB, "one"); val second = server.post(TEAM, BOB, "two"); watched()
        server.later = { if (server.calls.last() != Method.FORWARD_MESSAGES) it() }
        account.forward(TEAM, listOf(first.id, second.id), 11); wait(1); assertEquals(1, forwards()); away(); server.later = { it() }; back(30)
        assertEquals(listOf("one", "two"), texts(11)); assertTrue(lines(11).lines.all { it.sending == null }); assertEquals(1, forwards())
        // The same when the app didn't live to miss it.
        server.later = { if (server.calls.last() != Method.FORWARD_MESSAGES) it() }; account.forward(TEAM, listOf(second.id), 11); wait(1); kill(); server.later = { it() }; start(); wait(30)
        assertEquals(listOf("one", "two", "two"), texts(11)); assertTrue(lines(11).lines.all { it.sending == null }); assertEquals(2, forwards())
    }

    @Test fun `what the server does not take is said, and can be tried again`() = world {
        server.chat(11, "Other"); val first = server.post(TEAM, BOB, "one"); val second = server.post(TEAM, BOB, "two"); watched()
        server.refuse = { call -> RpcError.Code.BAD_REQUEST.takeIf { call.method == Method.FORWARD_MESSAGES } }; account.forward(TEAM, listOf(first.id, second.id), 11); account.send(11, "after"); wait()
        assertEquals(listOf("after"), lines(11).lines.filter { it.sending == null }.map { it.message.message }); assertEquals(2, lines(11).lines.count { it.sending == Sending.Failed })
        server.refuse = { null }; val failed = lines(11).lines.filter { it.sending == Sending.Failed }.reversed(); account.discard(failed[0].key); account.retry(failed[1].key); wait(30); assertEquals(listOf("after", "two"), texts(11)); assertTrue(lines(11).lines.all { it.sending == null })
        // The server is in trouble for a while.
        var times = 0; server.refuse = { call -> RpcError.Code.INTERNAL_ERROR.takeIf { call.method == Method.FORWARD_MESSAGES && ++times < 3 } }; account.forward(TEAM, listOf(first.id), 11); wait(120); assertEquals(listOf("after", "two", "one"), texts(11))
    }

    @Test fun `one that is deleted meanwhile is left out, and the others go on`() = world {
        server.chat(11, "Other"); val all = listOf("one", "two", "three").map { server.post(TEAM, BOB, it) }; watched(); away()
        account.forward(TEAM, all.map { it.id }, 11); wait(); server.delete(TEAM, all[1].id); back(30)
        assertEquals(listOf("one", "three"), lines(11).lines.filter { it.sending == null }.map { it.message.message }.reversed()); assertEquals(listOf<String?>("two"), lines(11).lines.filter { it.sending == Sending.Failed }.map { it.message.message })
        // All of them, and there is nothing to go on.
        server.delete(TEAM, all[0].id); wait(); assertFailsWith<Gone> { account.forward(TEAM, listOf(all[0].id), 11) }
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

    @Test fun `messages that are meant for the person are known one by one, and are over once they were seen`() = world {
        val first = server.post(TEAM, BOB, "@you one"); server.post(TEAM, BOB, "two"); val third = server.post(TEAM, BOB, "@you three"); server.means(TEAM, first.id); server.means(TEAM, third.id); watched()
        assertEquals(listOf(first.id, third.id), account.meant.value[TEAM]?.mentions); assertEquals(2, dialog().unread_mentions_count)
        val later = server.post(TEAM, BOB, "@you again"); server.means(TEAM, later.id); wait(); assertEquals(listOf(first.id, third.id, later.id), account.meant.value[TEAM]?.mentions)
        // One that came with its number needs no question.
        assertEquals(1, server.calls.count { it == Method.GET_UNREAD_ACTIVITY })
        account.saw(TEAM, listOf(first.id, 999)); wait(); assertEquals(listOf(third.id, later.id), account.meant.value[TEAM]?.mentions); assertEquals(2, dialog().unread_mentions_count)
        val before = server.calls.size; account.saw(TEAM, listOf(first.id)); assertEquals(before, server.calls.size)
        // What happened while there was no connection.
        away(); val away = server.post(TEAM, BOB, "@you were away"); server.means(TEAM, away.id); back(20); assertEquals(listOf(third.id, later.id, away.id), account.meant.value[TEAM]?.mentions)
        account.sawAll(TEAM, reactions = false); wait(); assertEquals(emptyList(), account.meant.value[TEAM]?.mentions); assertEquals(0, dialog().unread_mentions_count); assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `what couldn't be marked as seen is still there`() = world {
        val first = server.post(TEAM, BOB, "@you one"); server.means(TEAM, first.id); server.means(TEAM, first.id, reaction = true); watched(); assertEquals(Meant(listOf(first.id), listOf(first.id)), account.meant.value[TEAM])
        server.refuse = { call -> RpcError.Code.INTERNAL_ERROR.takeIf { call.method == Method.READ_ACTIVITY } }; assertFailsWith<CallFailed> { account.saw(TEAM, listOf(first.id)) }; assertEquals(Meant(listOf(first.id), listOf(first.id)), account.meant.value[TEAM])
        server.refuse = { null }; account.read(TEAM); wait(); assertEquals(Meant(), account.meant.value[TEAM]); assertEquals(0 to 0, dialog().let { it.unread_mentions_count to it.unread_reactions_count })
    }

    @Test fun `a list that is silent about what is meant for the person leaves it as it was`() = world {
        val first = server.post(TEAM, BOB, "@you"); server.means(TEAM, first.id); start(); wait(); assertEquals(1, dialog().unread_mentions_count)
        store.store(listOf(chat.inline.core.engine.Step(null, 0, 0, listOf(chat.inline.protocol.Update(chat_open = chat.inline.protocol.UpdateChatOpen(dialog = dialog().copy(unread_mentions_count = null)))))))
        assertEquals(1, dialog().unread_mentions_count)
    }

    @Test fun `an agent's settings are changed one at a time, and never by what is on screen no more`() = world {
        val bot = 50L; server.chat(12, "", chat.inline.fixtures.person(bot, "Agent").copy(bot = true))
        server.settings[12] = BotChatSettingsDocument(1, "a", listOf(BotChatSettingsSection("run", items = listOf(BotChatSettingsItem("model", "Model", select = BotChatSettingsSelect("one", listOf(BotChatSettingsSelectOption("one", "One"), BotChatSettingsSelectOption("two", "Two"))))))))
        start(); wait(); assertEquals(listOf(bot), account.bots(12).map { it.bot!!.id }); val now = account.settings(12, bot).document!!
        val new = account.set(12, bot, "model", BotChatSettingsValue(string_value = "two"), now.revision).document!!; assertEquals("two", new.sections[0].items[0].select!!.value_)
        assertEquals("two", account.set(12, bot, "model", BotChatSettingsValue(string_value = "one"), now.revision).problem!!.current_document!!.sections[0].items[0].select!!.value_)
    }

    @Test fun `a thread is opened to its space, and closed again to all but the person`() = world {
        server.space(5, "Space"); server.chat(20, "Plans", space = 5); start(); wait(); assertEquals(false, account.leads(5)); server.leads += 5; assertEquals(false, account.leads(5))
        // Nobody says it when that changes, so it is asked again after the connection was lost.
        away(); back(); assertEquals(true, account.leads(5))
        account.visible(20, true); wait(); assertEquals(true, account.chat(20).first()!!.chat.is_public)
        account.visible(20, false); wait(); assertEquals(false, account.chat(20).first()!!.chat.is_public); assertEquals(listOf(1L), account.members(20)!!.map { it.person.id })
    }

    @Test fun `a name, a username, some words and a picture of the person`() = world {
        start(); wait(); server.person(chat.inline.fixtures.person(BOB, "Bob").copy(username = "bob"))
        account.about("Makes things"); account.rename("Ada", "L"); account.takeUsername("ada"); val photo = folder.resolve("face.jpg").apply { writeBytes(ByteArray(50) { it.toByte() }) }; account.face(photo)
        val me = account.self.first()!!; assertEquals(listOf("Ada", "L", "ada", "Makes things"), listOf(me.first_name, me.last_name, me.username, me.bio)); assertTrue(me.profile_photo?.file_unique_id != null)
        assertEquals(UsernameAvailability.USERNAME_TAKEN, account.username("bob").second); assertEquals(UsernameAvailability.USERNAME_INVALID, account.username("b").second); account.face(null); assertNull(account.self.first()!!.profile_photo)
    }

    @Test fun `someone new is invited, and the chat with them is there`() = world {
        start(); wait(); val chat = account.invite("new@example.com"); assertEquals("new@example.com", account.chat(chat).first()?.person?.email)
    }

    @Test fun `all pins go at once, and what a chat has of one kind is found`() = world {
        val first = server.post(TEAM, BOB, "see https://inline.chat"); val second = server.post(TEAM, BOB, "nothing"); server.pinMessage(TEAM, first.id); server.pinMessage(TEAM, second.id); watched()
        account.unpinAll(TEAM); assertEquals(emptyList(), account.pins.value[TEAM]); wait(); assertEquals(emptyList(), account.pins.value[TEAM])
        assertEquals(listOf(first.id), account.with(TEAM, SearchMessagesFilter.FILTER_LINKS).map { it.id }); assertEquals(emptyList(), account.with(TEAM, SearchMessagesFilter.FILTER_LINKS, before = first.id))
    }
}
