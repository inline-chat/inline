package chat.inline.core

import androidx.room3.Room
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Lines
import chat.inline.core.data.Listed
import chat.inline.core.data.Store
import chat.inline.core.data.acks
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Connection
import chat.inline.core.engine.Engine
import chat.inline.core.engine.Link
import chat.inline.core.engine.secure.ChoosingTransport
import chat.inline.core.engine.secure.Keys
import chat.inline.core.engine.secure.SecureKeys
import chat.inline.protocol.ConnectionInit
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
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
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

/**
 * Against the real server. `bun run verify run android-core` starts one, plays Bob with the TypeScript SDK and runs this;
 * the two tell each other what to do next by the messages they send. It runs twice, over Realtime V2 and over V3.
 */
@EnabledIfEnvironmentVariable(named = "INLINE_TEST_SERVER", matches = ".+")
class LiveTest {
    private val server = System.getenv("INLINE_TEST_SERVER")
    private val files = File(System.getenv("INLINE_TEST_FILES") ?: ".")
    private val mark = System.getenv("INLINE_TEST_MARK") ?: "none"
    private val secure = System.getenv("INLINE_TEST_REALTIME") == "V3"
    private val http = OkHttpClient()
    /** What the phone keeps, as bytes like the real one, and which connections it had. */
    private val keys = object : Keys {
        @Volatile private var kept: ByteArray? = null
        override suspend fun load() = kept?.let(SecureKeys::from)
        override suspend fun keep(new: SecureKeys) { kept = new.bytes() }
    }
    private val notes = CopyOnWriteArrayList<String>()
    @Volatile private var skipped = 0L

    private class Phone(val account: Account, val conditions: MutableStateFlow<Conditions>, val problems: List<Throwable>, val stop: suspend () -> Unit)

    private fun device() = Device(UUID.randomUUID().toString(), "Live test", "0.1.0", 1, "17", "Europe/Berlin")

    private fun CoroutineScope.phone(session: Session, device: Device): Phone {
        val database = InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), Dispatchers.IO); val store = Store(database)
        val conditions = MutableStateFlow(Conditions(1, true)); val problems = ArrayList<Throwable>()
        val hello = ConnectionInit(token = session.token, build_number = device.build, layer = 2, client_version = device.app, os_version = device.os, device_id = device.id, client_type = "android", time_zone = device.timeZone)
        val transport = ChoosingTransport(http, server, session, keys, debug = true, { notes += it }) { System.nanoTime() / 1_000_000 + skipped }
        val connection = Connection(transport, hello, conditions, System::currentTimeMillis)
        val account = Account(store, Engine(connection, store, { problems += it }), Outbox(java.nio.file.Files.createTempDirectory("outbox").toFile()), problem = { problems += it })
        val job = launch(Dispatchers.Default) { launch { transport.prepare() }; account.run() }
        return Phone(account, conditions, problems) { job.cancelAndJoin(); store.close() }
    }

    private suspend fun <T> Flow<T>.until(what: String, seconds: Int = 20, fits: (T) -> Boolean): T {
        var last: T? = null
        return withTimeoutOrNull(seconds * 1000L) { first { last = it; fits(it) } } ?: throw AssertionError("no $what after $seconds s, last: ${(last as? List<*>)?.map { (it as? Listed)?.chat?.title } ?: last.toString().take(400)}")
    }
    private suspend fun noted(vararg all: String) { repeat(200) { if (notes.size < all.size) delay(100) }; assertEquals(all.toList(), notes.toList()) }
    /** Off the network and on again. */
    private suspend fun Phone.reconnect(network: Long) {
        conditions.value = Conditions(null, true); account.link.until("end of the connection") { it == Link.Waiting }
        conditions.value = Conditions(network, true); account.link.until("connection") { it == Link.Online }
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
        // It asked for keys for V3. The server gives none to an Android phone so far, and that costs nothing.
        val before = arrayOf("V2", "no keys for V3: INELIGIBLE"); noted(*before)
        File(files, "android-$mark.user").writeText("${session.user}\n${session.token}")
        if (secure) {
            // Until the other side changes the server's mind. Then five minutes later the next connection brings the keys, and the one after it uses them.
            val allowed = File(files, "android-$mark.allowed"); repeat(200) { if (!allowed.exists()) delay(100) }; assertTrue(allowed.exists(), "V3 is allowed")
            skipped += 300_000; phone.reconnect(10); noted(*before, "V2", "keys for V3"); phone.reconnect(11); noted(*before, "V2", "keys for V3", "V3")
        }
        // Bob writes to us now: sixty messages, more than a page.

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

        // He has our Ack, and we have his. Ours is taken back.
        val bob = listed.person!!; val answer = account.lines(chat, 100).first().lines.single { it.message.message == "answer $mark" }.message.id
        fun Lines.acks(id: Long) = lines.single { it.message.id == id }.message.acks.map { it.user_id }
        account.ack(chat, answer, true); assertEquals(listOf(session.user), account.lines(chat, 100).until("our Ack") { it.acks(answer).isNotEmpty() }.acks(answer)); account.send(chat, "acked $mark")
        account.lines(chat, 100).until("Bob's Ack") { it.acks(stored.message.id) == listOf(bob.id) }
        account.ack(chat, answer, false); account.lines(chat, 100).until("our Ack to go") { it.acks(answer).isEmpty() }; account.nudge(chat)
        // He has no username, and nobody's phone rings.
        val text = "@Bob, quiet $mark"; account.send(chat, text, mentions = MessageEntities(listOf(MessageEntity(type = MessageEntity.Type.TYPE_MENTION, offset = 0, length = 4, mention = MessageEntity.MessageEntityMention(bob.id)))), silent = true)
        account.lines(chat, 100).until("the nudge to be stored") { lines -> lines.lines.any { it.message.media?.nudge != null && it.sending == null } }
        // A bot of ours says what it can be told.
        val bot = account.chats.until("the chat with the bot") { chats -> chats.any { it.person?.bot == true } }.single { it.person?.bot == true }; account.askCommands(bot.id)
        assertEquals(listOf("model" to "[name]", "stop" to null), account.commands.value[bot.id]!!.single().let { one -> assertEquals(bot.person?.id, one.bot?.id); one.commands.map { it.command to it.args_hint } })

        // While we are away, Bob edits his first message, deletes his second one and writes three more.
        account.send(chat, "away $mark"); account.lines(chat, 100).until("the last word to be sent") { lines -> lines.lines.none { it.sending != null } }
        phone.conditions.value = Conditions(null, true); account.link.until("end of the connection") { it == Link.Waiting }
        val news = File(files, "android-$mark.done"); repeat(200) { if (!news.exists()) delay(100) }; assertTrue(news.exists(), "Bob did his part")
        phone.conditions.value = Conditions(2, true)
        val after = account.lines(chat, 100).until("what we missed") { "back 3 $mark" in it.texts() }
        assertTrue("1 edited $mark" in after.texts()); assertTrue("2 $mark" !in after.texts()); assertEquals(68, after.lines.size)
        account.read(chat, after.lines.first().message.id)
        account.chats.until("nothing unread") { chats -> chats.single { it.chat.id == chat }.dialog.unread_count == 0 }

        // Bob starts a chat with us that has two threads. We open the threads somewhere else. The chat opens when he mentions us in it.
        account.send(chat, "ready $mark"); val threads = setOf("Detail $mark", "Loose $mark"); val all = threads + "Plan $mark"
        fun titles(chats: List<Listed>) = chats.filter { it.person == null }.mapNotNull { it.chat.title }.toSet()
        fun here(chats: List<Listed>) = titles(chats.filter { it.open })
        account.chats.until("the threads, and not the chat that nobody opened") { here(it) == threads }; account.send(chat, "threads there $mark")
        val plan = account.chats.until("the chat") { here(it) == all }.single { it.chat.title == "Plan $mark" }.chat.id
        // Someone we don't know wrote in it, and gets a name.
        val looking = launch { account.watch(plan) }; val carol = account.lines(plan, 100).until("Carol's message") { "from carol $mark" in it.texts() }.lines.single { it.message.message == "from carol $mark" }.message.from_id
        repeat(100) { if (account.users(setOf(carol)).isEmpty()) delay(100) }; assertEquals("Carol", account.users(setOf(carol))[carol]?.first_name)
        looking.cancel(); account.send(chat, "all there $mark")
        // He takes us out of the chat, and adds us again: nobody mentions the threads.
        account.chats.until("all of them to go") { titles(it).isEmpty() }; account.send(chat, "all gone $mark")
        account.chats.until("all of them to come back") { chats -> here(chats) == all && chats.all { it.newest != null || it.person?.bot == true } }; account.send(chat, "all back $mark")
        account.chats.until("the chat to be closed") { here(it) == threads && titles(it) == all }; account.send(chat, "closed $mark")
        val guest = threads + "Guest $mark"; account.chats.until("the thread in a chat of others") { here(it) == guest }; account.send(chat, "guest here $mark")
        account.chats.until("that thread to go") { here(it) == threads && "Guest $mark" !in titles(it) }; account.send(chat, "guest gone $mark")
        account.chats.until("that thread to come back") { here(it) == guest }; account.send(chat, "guest back $mark")
        account.lines(chat, 100).until("the last word to be sent") { lines -> lines.lines.none { it.sending != null } }; val texts = account.lines(chat, 100).first().texts()

        // The same person with an empty phone pages back to the beginning.
        watching.cancel(); phone.stop(); val second = phone(session, device)
        second.account.chats.until("the chat on the empty phone") { chats -> chats.any { it.chat.id == chat } && here(chats) == guest }
        val watchingToo = launch { second.account.watch(chat) }; second.account.lines(chat, 100).until("its newest messages") { it.from != null && it.lines.isNotEmpty() }
        second.account.readBack(chat); assertEquals(texts, second.account.lines(chat, 100).first().texts())

        assertEquals(emptyList(), (phone.problems + second.problems).map { it.toString() })
        // After being away and on the empty phone it was the same again, and nothing else in between. The latter asks for keys anew.
        if (secure) noted(*before, "V2", "keys for V3", "V3", "V3", "V3") else noted(*before, "V2", *before)
        watchingToo.cancel(); second.stop(); signIn.signOut(session)
    }
}
