package chat.inline.core

import androidx.room3.Room
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Lines
import chat.inline.core.data.Store
import chat.inline.core.engine.Conditions
import chat.inline.core.engine.Connection
import chat.inline.core.engine.Engine
import chat.inline.core.engine.Ledger
import chat.inline.core.engine.Transport
import chat.inline.fixtures.PretendServer
import chat.inline.protocol.ConnectionInit
import java.io.File
import java.nio.file.Files
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import kotlin.random.Random

const val BOB = 2L
const val TEAM = 10L

/** A phone and a server on one thread and a made-up clock, so an hour of trouble takes a moment and always goes the same way. */
@OptIn(ExperimentalCoroutinesApi::class)
class World(val test: TestScope, seed: Int = 1) {
    val random = Random(seed)
    /** Milliseconds that the phone was asleep. Nothing that waits hears of that time. */
    var slept = 0L
    val clock = { START + test.currentTime + slept }
    val server = PretendServer(clock = clock)
    private val dispatcher = StandardTestDispatcher(test.testScheduler)
    private val database = InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), dispatcher)
    val conditions = MutableStateFlow(Conditions(network = 1, visible = true))
    val problems = ArrayList<Throwable>()
    /** Where the app keeps what it still has to send. */
    val folder: File = Files.createTempDirectory("outbox").toFile()
    val arrived = ArrayList<Arrived>()
    lateinit var store: Store
    lateinit var account: Account
    private var running: Job? = null

    /** The app starts. What it stored before is still there. */
    fun start(ledger: (Store) -> Ledger = { it }, transport: Transport = server) {
        store = Store(database)
        val connection = Connection(transport, ConnectionInit(token = "t"), conditions, clock, random)
        account = Account(store, Engine(connection, ledger(store), { problems += it }, dispatcher), Outbox(folder, dispatcher) { arrived += it }, clock, random, { problems += it })
        running = test.backgroundScope.launch(dispatcher) { account.run() }
    }

    /** The phone ends the app, whatever it is doing. */
    suspend fun kill() { running?.cancelAndJoin() }

    suspend fun lines(chat: Long, limit: Int = 50): Lines = account.lines(chat, limit).first()
    suspend fun texts(chat: Long, limit: Int = 50) = lines(chat, limit).lines.map { it.message.message }.reversed()
    suspend fun close() { kill(); database.close(); folder.deleteRecursively() }

    companion object { const val START = 1_798_300_000_000L }
}

fun world(seed: Int = 1, body: suspend World.() -> Unit) = runTest {
    val world = World(this, seed)
    world.server.chat(TEAM, "Team"); world.server.person(chat.inline.fixtures.person(BOB, "Bob"))
    try { world.body() } finally { world.close() }
}

/** What the main list says. */
suspend fun World.ids() = account.chats.first().filter { it.open }.map { it.id }
/** Those of [chats] that are on the phone, in the main list or not. */
suspend fun World.here(vararg chats: Long) = chats.filter { account.chat(it).first() != null }
suspend fun World.dialog(chat: Long = TEAM) = account.chat(chat).first()!!.dialog
suspend fun World.unread(chat: Long = TEAM) = dialog(chat).unread_count

suspend fun World.away() { conditions.value = Conditions(null, true); wait() }
suspend fun World.back(seconds: Int = 5) { conditions.value = Conditions(1, true); wait(seconds) }

suspend fun World.wait(seconds: Int = 5) = kotlinx.coroutines.delay(seconds * 1000L)
