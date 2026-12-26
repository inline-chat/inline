package chat.inline.core.engine

import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcResult
import chat.inline.protocol.Update
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The engine written in Kotlin: one [Connection] and [Sync] on top of it, on one thread. */
class KotlinEngine(
    private val connection: Connection,
    private val ledger: Ledger,
    /** For the log: something the server said that we can't use, or that we couldn't store. */
    private val problem: (Throwable) -> Unit = {},
    private val thread: CoroutineDispatcher = Dispatchers.Default.limitedParallelism(1),
) : Engine {
    override val link: StateFlow<Link> get() = connection.link

    override suspend fun run() = withContext(thread) {
        coroutineScope {
            val sync = Sync(ledger, connection::callInTurn, problem, this)
            var again: Job? = null
            launch {
                for (event in connection.events) try {
                    when (event) {
                        Connection.Event.Opened -> sync.opened()
                        is Connection.Event.Pushed -> sync.pushed(event.updates)
                        is Connection.Event.Needed -> sync.need(event.chat, event.changed)
                        is Connection.Event.Turn -> event.came.complete(Unit)
                    }
                } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                    // Such as a full disk. What wasn't stored has not moved a position, so starting over finds it again.
                    problem(trouble)
                    if (again?.isActive != true) again = this@coroutineScope.launch { delay(START_OVER_AFTER); connection.events.send(Connection.Event.Opened) }
                }
            }
            connection.run()
            coroutineContext.cancelChildren()
        }
    }

    override suspend fun call(call: RpcCall, again: Boolean) = connection.call(call, again)
    override fun answered(updates: List<Update>) { if (updates.isNotEmpty()) connection.events.trySend(Connection.Event.Pushed(updates)) }
    override fun need(chat: Long, changed: Boolean) { connection.events.trySend(Connection.Event.Needed(chat, changed)) }

    private companion object { const val START_OVER_AFTER = 30_000L }
}
