package chat.inline.core

import chat.inline.fixtures.person
import chat.inline.protocol.DialogNotificationSettings
import chat.inline.protocol.InputMedia
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.MessageNudge
import chat.inline.protocol.MessageSendMode
import chat.inline.protocol.NotificationSettings
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What the phone rings for, when its own connection says that something came. */
class NewsTest {
    private val heard = ArrayList<String>(); private val ways = ArrayList<News>()
    private suspend fun World.listening() {
        start(); wait()
        test.backgroundScope.launch { account.news.collect { one ->
            ways += one
            heard += when (one) { is News.Said -> (if (one.urgent) "!" else "") + (if (one.silent) "~" else "") + "${one.from?.first_name}: ${one.message.message}"; is News.Reacted -> "${one.from?.first_name} ${one.emoji} ${one.message.message}"; is News.Gone -> "gone ${one.messages}" }
        } }
        wait()
    }
    private suspend fun World.heard(): List<String> { wait(); return heard.toList().also { heard.clear() } }

    @Test fun `what is new, and not what was there, what is one's own, or what was read elsewhere`() = world {
        server.post(TEAM, BOB, "old"); listening(); assertEquals(emptyList(), heard())
        server.post(TEAM, BOB, "hi"); server.post(TEAM, 1, "mine"); server.note(TEAM, "a line"); assertEquals(listOf("Bob: hi"), heard())
        // While the app has no connection: all of it, once there is one.
        away(); server.post(TEAM, BOB, "one"); server.post(TEAM, BOB, "two"); back(); assertEquals(listOf("Bob: one", "Bob: two"), heard())
        away(); server.post(TEAM, BOB, "seen"); server.readElsewhere(TEAM); server.post(TEAM, BOB, "not seen"); back(); assertEquals(listOf("Bob: not seen"), heard())
        server.edit(TEAM, 2, "changed"); assertEquals(emptyList(), heard()); assertTrue(problems.isEmpty(), problems.toString())
    }

    @Test fun `so much came that the chats are read as a whole`() = world {
        server.post(TEAM, BOB, "old"); listening(); server.longest = 3; away(); repeat(8) { server.post(TEAM, BOB, "n$it") }; back()
        assertEquals("Bob: n7", heard().last()); server.post(TEAM, BOB, "after"); assertEquals(listOf("Bob: after"), heard())
    }

    @Test fun `the first word of someone new`() = world {
        listening(); server.chat(30, "", with = person(3, "Cem"), open = false); server.post(30, 3, "hello"); assertEquals(listOf("Cem: hello"), heard())
        server.post(30, 3, "again"); assertEquals(listOf("Cem: again"), heard())
    }

    @Test fun `only what is meant for the person`() = world {
        server.chat(30, "", with = person(3, "Cem")); val mine = server.post(TEAM, 1, "mine").id; val theirs = server.post(TEAM, BOB, "theirs").id; listening()
        server.notifyElsewhere(NotificationSettings(mode = NotificationSettings.Mode.MODE_MENTIONS)); wait()
        server.post(TEAM, BOB, "nothing"); server.post(TEAM, BOB, "to me") { it.copy(reply_to_msg_id = mine) }; server.post(TEAM, BOB, "to others") { it.copy(reply_to_msg_id = theirs) }; server.post(TEAM, BOB, "@you") { it.copy(mentioned = true) }; server.post(30, 3, "direct")
        assertEquals(listOf("Bob: to me", "Bob: @you", "Cem: direct"), heard())
        // Chosen for this chat alone: what answers the person, and not every word.
        val asked = server.post(30, 1, "asked").id; account.notify(30, DialogNotificationSettings.Mode.MODE_MENTIONS)
        server.post(30, 3, "lunch?"); server.post(30, 3, "done") { it.copy(reply_to_msg_id = asked) }; server.post(30, 3, "👋") { it.copy(media = nudge) }
        assertEquals(listOf("Cem: done", "Cem: 👋"), heard()); account.notify(30, null)
        account.notify(NotificationSettings(mode = NotificationSettings.Mode.MODE_ONLY_MENTIONS, disable_dm_notifications = true)); assertEquals(NotificationSettings.Mode.MODE_ONLY_MENTIONS, server.notifying.mode)
        server.post(TEAM, BOB, "to me") { it.copy(reply_to_msg_id = mine) }; server.post(TEAM, BOB, "@you") { it.copy(mentioned = true) }; server.post(30, 3, "direct"); server.post(30, 3, "👋") { it.copy(media = nudge) }
        assertEquals(listOf("Bob: @you", "Cem: 👋"), heard())
    }

    @Test fun `what is set for a chat counts first, also in its threads`() = world {
        server.chat(11, "Thread", parent = TEAM); listening()
        account.mute(TEAM, true); server.post(TEAM, BOB, "no"); server.post(11, BOB, "no"); assertEquals(emptyList(), heard())
        // Someone who really needs the person comes through.
        server.post(TEAM, BOB, "👋") { it.copy(media = nudge) }; server.post(TEAM, BOB, "🚨") { it.copy(media = nudge) }; assertEquals(listOf("!Bob: 🚨"), heard())
        account.notify(11, DialogNotificationSettings.Mode.MODE_ALL); server.post(11, BOB, "yes"); assertEquals(listOf("Bob: yes"), heard())
        account.notify(TEAM, null); account.notify(NotificationSettings(mode = NotificationSettings.Mode.MODE_NONE)); server.post(TEAM, BOB, "no"); server.post(11, BOB, "yes"); assertEquals(listOf("Bob: yes"), heard())
        assertEquals(DialogNotificationSettings.Mode.MODE_ALL, dialog(11).notification_settings?.mode); assertNull(dialog(TEAM).notification_settings)
    }

    @Test fun `what is sent without a sound, and several that are one`() = world {
        listening(); server.post(TEAM, BOB, "psst") { it.copy(send_mode = MessageSendMode.MODE_SILENT) }; assertEquals(emptyList(), heard())
        repeat(3) { i -> server.post(TEAM, BOB, "photo $i") { it.copy(grouped_id = 5) } }; assertEquals(listOf("Bob: photo 0"), heard())
        server.notifyElsewhere(NotificationSettings(mode = NotificationSettings.Mode.MODE_ALL, silent = true)); wait(); server.post(TEAM, BOB, "hi"); server.post(TEAM, BOB, "🚨") { it.copy(media = nudge) }; assertEquals(listOf("~Bob: hi", "!Bob: 🚨"), heard())
    }

    @Test fun `reactions to one's own, and what is taken away again`() = world {
        val mine = server.post(TEAM, 1, "mine").id; val theirs = server.post(TEAM, BOB, "theirs").id; listening()
        server.react(TEAM, mine, BOB, "🎉"); server.react(TEAM, theirs, 3, "🎉"); server.react(TEAM, mine, 1, "👍"); assertEquals(listOf("Bob 🎉 mine"), heard())
        account.notify(server.notifying.copy(reactions = false)); server.react(TEAM, mine, BOB, "👍"); assertEquals(emptyList(), heard())
        val gone = server.post(TEAM, BOB, "oops").id; assertEquals(listOf("Bob: oops"), heard()); server.delete(TEAM, gone); assertEquals(listOf("gone [$gone]"), heard())
        // Both at once: nobody hears of it after it is gone.
        val soon = server.post(TEAM, BOB, "typo").id; server.delete(TEAM, soon); assertEquals("gone [$soon]", heard().last())
    }

    @Test fun `the settings come before anything rings, however late that is`() = world {
        server.notifying = NotificationSettings(mode = NotificationSettings.Mode.MODE_NONE)
        server.later = { answer -> test.backgroundScope.launch { delay(2_000); answer() } }; listening(); server.post(TEAM, BOB, "no"); assertEquals(emptyList(), heard())
        // The server said no: what was chosen isn't so.
        wait(10); server.later = { it() }; server.refuse = { chat.inline.protocol.RpcError.Code.BAD_REQUEST }
        assertFailsWith<Exception> { account.notify(NotificationSettings(mode = NotificationSettings.Mode.MODE_ALL)) }; assertEquals(NotificationSettings.Mode.MODE_NONE, account.notifying.value?.mode)
    }

    @Test fun `the server is told how to wake the phone, and what it was woken for is brought`() = world {
        listening(); val key = PushKey.new(); assertFailsWith<Exception> { account.register("fid", key) }
        server.pushes = true; account.register("fid", key); val device = server.device!!
        assertEquals("fid", device.notification_method?.fcm?.installation_id); assertEquals(key.name, device.push_content_encryption_key?.key_id); assertEquals(32, device.push_content_encryption_key?.public_key?.size); assertEquals(2, device.push_content_version)
        // It came, and the change that says so didn't.
        server.pushing = false; val new = server.post(TEAM, BOB, "woke you").id; account.bring(TEAM, new); assertEquals("woke you", texts(TEAM).first()); assertEquals(listOf("Bob: woke you"), heard())
        account.unregister(); assertNull(server.device)
    }

    private val nudge = MessageMedia(nudge = MessageNudge())
}
