package chat.inline.core

import androidx.room3.Room
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Lines
import chat.inline.core.data.Listed
import chat.inline.core.data.Store
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Connection
import chat.inline.core.engine.KotlinEngine
import chat.inline.core.engine.Link
import chat.inline.core.engine.PlainTransport
import chat.inline.protocol.ConnectionInit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.OkHttpClient
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable
import java.io.File
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Against the real server. `bun run verify run android-core` starts one, plays Bob with the TypeScript SDK and runs this;
 * the two tell each other what to do next by the messages they send.
 */
@EnabledIfEnvironmentVariable(named = "INLINE_TEST_SERVER", matches = ".+")
class LiveTest {
    private val server = System.getenv("INLINE_TEST_SERVER")
    private val files = File(System.getenv("INLINE_TEST_FILES") ?: ".")
    private val mark = System.getenv("INLINE_TEST_MARK") ?: "none"
    private val http = OkHttpClient()

    private class Phone(val account: Account, val conditions: MutableStateFlow<Conditions>, val problems: List<Throwable>, val stop: suspend () -> Unit)

    private fun device() = Device(UUID.randomUUID().toString(), "Live test", "0.1.0", 1, "17", "Europe/Berlin")

    private fun CoroutineScope.phone(session: Session, device: Device): Phone {
        val database = InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), Dispatchers.IO); val store = Store(database)
        val conditions = MutableStateFlow(Conditions(1, true)); val problems = ArrayList<Throwable>()
        val hello = ConnectionInit(token = session.token, build_number = device.build, layer = 2, client_version = device.app, os_version = device.os, device_id = device.id, client_type = "android", time_zone = device.timeZone)
        val connection = Connection(PlainTransport(http, server.replaceFirst("http", "ws") + "/realtime"), hello, conditions, System::currentTimeMillis)
        val account = Account(store, KotlinEngine(connection, store, { problems += it }), problem = { problems += it })
        val job = launch(Dispatchers.Default) { account.run() }
        return Phone(account, conditions, problems) { job.cancelAndJoin(); store.close() }
    }

    private suspend fun <T> Flow<T>.until(what: String, seconds: Int = 20, fits: (T) -> Boolean): T {
        var last: T? = null
        return withTimeoutOrNull(seconds * 1000L) { first { last = it; fits(it) } } ?: throw AssertionError("no $what after $seconds s, last: ${last.toString().take(400)}")
    }
    private suspend fun Account.readBack(chat: Long) {
        repeat(5) { lines(chat, 100).first().let { if (!it.complete) older(chat, it) } }
        lines(chat, 100).first().let { assertTrue(it.complete, "from ${it.from}, more ${it.more}") }
    }
    private fun Lines.texts() = lines.map { it.message.message.orEmpty() }

    @Test fun `a new account, a chat with someone else, and being away`() = runBlocking {
        val device = device(); val signIn = SignIn(http, server, device); val email = "android-$mark@inline.test"
        val sent = signIn.sendCode(email)
        val mail = File(files, "codes/$email.txt")
        repeat(100) { if (!mail.exists()) delay(100) }
        val session = signIn.verify(sent, mail.readText().trim(), if (sent.needsInvite) "AAAAAAAA" else null)
        assertFalse(session.named); signIn.name(session, "Ann", "")
        val phone = phone(session, device); val account = phone.account
        account.link.until("connection") { it == Link.Online }
        // Bob writes to us now: sixty messages, more than a page.
        File(files, "android-$mark.user").writeText("${session.user}\n${session.token}")

        val listed = account.chats.until("chat with Bob") { chats -> chats.any { it.newest?.message == "60 $mark" } }.single { it.newest?.message == "60 $mark" }
        val chat = listed.chat.id; assertEquals("Bob", listed.person?.first_name)
        val watching = launch { account.watch(chat) }
        account.lines(chat, 100).until("the newest messages") { it.from != null && it.texts().firstOrNull() == "60 $mark" }
        // Those are a page of fifty at most. The rest comes when someone scrolls up.
        account.readBack(chat); assertEquals(List(60) { "${60 - it} $mark" }, account.lines(chat, 100).first().texts())

        account.send(chat, "**hello** $mark")
        val waiting = account.lines(chat, 100).until("our own line") { it.lines.first().message.message?.contains("hello") == true }.lines.first()
        val stored = account.lines(chat, 100).until("our line to be stored") { lines -> lines.lines.any { it.key == waiting.key && it.sending == null } }.lines.single { it.key == waiting.key }
        assertEquals("hello $mark", stored.message.message); assertTrue(stored.message.entities?.entities.orEmpty().isNotEmpty(), "the server reads Markdown")
        account.lines(chat, 100).until("Bob's answer") { "answer $mark" in it.texts() }

        // While we are away, Bob edits his first message, deletes his second one and writes three more.
        account.send(chat, "away $mark"); account.lines(chat, 100).until("the last word to be sent") { lines -> lines.lines.none { it.sending != null } }
        phone.conditions.value = Conditions(null, true); account.link.until("end of the connection") { it == Link.Waiting }
        val news = File(files, "android-$mark.done"); repeat(200) { if (!news.exists()) delay(100) }; assertTrue(news.exists(), "Bob did his part")
        phone.conditions.value = Conditions(2, true)
        val after = account.lines(chat, 100).until("what we missed") { "back 3 $mark" in it.texts() }
        assertTrue("1 edited $mark" in after.texts()); assertTrue("2 $mark" !in after.texts()); assertEquals(65, after.lines.size)
        account.read(chat, after.lines.first().message.id)
        account.chats.until("nothing unread") { chats -> chats.single { it.chat.id == chat }.dialog.unread_count == 0 }

        // Bob starts a chat with us, and a thread in it that is in our list. He takes us out of the chat, and adds us again: he doesn't mention the thread.
        account.send(chat, "ready $mark"); val both = setOf("Plan $mark", "Detail $mark")
        fun here(chats: List<Listed>) = chats.mapNotNull { it.chat.title }.filter { it in both }.toSet()
        account.chats.until("the chat and its thread") { here(it) == both }; account.send(chat, "both there $mark")
        account.chats.until("both to go") { here(it).isEmpty() }; account.send(chat, "both gone $mark")
        account.chats.until("both to come back") { chats -> here(chats) == both && chats.filter { it.chat.title in both }.all { it.newest != null } }
        account.lines(chat, 100).until("the last word to be sent") { lines -> lines.lines.none { it.sending != null } }; val all = account.lines(chat, 100).first().texts()

        // The same person with an empty phone pages back to the beginning.
        watching.cancel(); phone.stop(); val second = phone(session, device)
        second.account.chats.until("the chat on the empty phone") { chats -> chats.any { it.chat.id == chat } }
        val watchingToo = launch { second.account.watch(chat) }; second.account.lines(chat, 100).until("its newest messages") { it.from != null && it.lines.isNotEmpty() }
        second.account.readBack(chat); assertEquals(all, second.account.lines(chat, 100).first().texts())

        assertEquals(emptyList(), (phone.problems + second.problems).map { it.toString() })
        watchingToo.cancel(); second.stop(); signIn.signOut(session)
    }
}
