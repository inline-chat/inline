package chat.inline.core.engine.secure

import chat.inline.core.engine.Pipe
import chat.inline.protocol.AuthUpgradeSessionRequest
import chat.inline.protocol.ClientMessage
import chat.inline.protocol.ConnectionError
import chat.inline.protocol.ConnectionInit
import chat.inline.protocol.ConnectionOpen
import chat.inline.protocol.GetMeInput
import chat.inline.protocol.Method
import chat.inline.protocol.Pong
import chat.inline.protocol.RealtimeV3Request
import chat.inline.protocol.RealtimeV3Update
import chat.inline.protocol.RpcCall
import chat.inline.protocol.ServerProtocolMessage
import chat.inline.protocol.TransportPreference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import java.io.IOException

/** Realtime V3: the same messages as V2, inside an encryption of our own that also someone who can read TLS can't open. */
internal class SecureTransport(
    private val http: OkHttpClient,
    private val url: String,
    private val keys: Keys,
    private val ring: suspend () -> List<ServerKey>,
    private val ticks: () -> Long,
    private val dice: Dice = chat.inline.core.engine.secure.dice,
) {
    private suspend fun line(heard: (RealtimeV3Update) -> Unit = {}) = Line.open(http, url, dice, ticks, heard)

    /** Null when the server wants this session on V2. The pipe has everything the server sent, beginning with its welcome. */
    suspend fun open(kept: SecureKeys): Pipe? {
        var line: Line? = null
        // On the way back here it can be too late for whoever asked. Then nobody has the line, and it would stay open.
        return try { withContext(Dispatchers.Default) { open(kept) { line = it } } } catch (cancelled: CancellationException) { line?.close(); throw cancelled }
    }

    private suspend fun open(kept: SecureKeys, made: (Line) -> Unit): Pipe? {
        val messages = Channel<ServerProtocolMessage>(Channel.UNLIMITED); var welcomed = false
        // What comes before the welcome is found by asking what is new, as after every connection.
        fun hear(update: RealtimeV3Update) { if (welcomed) messages.trySend(ServerProtocolMessage(message = update.message)) }
        val line = stored(kept, ::hear) ?: fresh(kept, ::hear)
        made(line)
        return line.orClose {
            // This is also what makes the server send us updates. The token stays here: the key says who we are.
            val welcome = wait<ConnectionOpen> { answer ->
                talk!!.invoke(RealtimeV3Request(connection_init = ConnectionInit(supports_working = true))) { said ->
                    // An older server has no answer to this, and that is fine.
                    said.getOrNull()?.let { messages.trySend(ServerProtocolMessage(connection_open = it.connection_open ?: ConnectionOpen())); welcomed = true }
                    answer(said.map { it.connection_open ?: ConnectionOpen() })
                }
            }
            if (welcome.upgraded_session_transport == TransportPreference.TRANSPORT_PREFERENCE_LEGACY) { close(); null } else SecurePipe(line, messages, ticks)
        }
    }

    /** With the temporary key of last time, if the server still takes it and it is good for some time. */
    private suspend fun stored(kept: SecureKeys, heard: (RealtimeV3Update) -> Unit): Line? {
        val old = kept.temporary ?: return null
        return line(heard).orClose {
            use(old.key, old.salt, old.expires)
            // Any other trouble says nothing about the key, so it stays.
            try { ping() } catch (_: KeyRefused) { return@orClose null }
            // Only now is it known what time it is for the server.
            if (talk!!.due) { close(); null } else this
        }
    }

    /** With a new temporary key, which is kept before anything is said under it. */
    private suspend fun fresh(kept: SecureKeys, heard: (RealtimeV3Update) -> Unit): Line = line(heard).orClose {
        val made = agree(ring(), temporary = true)
        bind(kept.permanent.key); ping()
        // It works, so a phone that can't write it down goes on with it, and makes another one next time.
        try { keys.keep(kept.with(temporary = SecureKeys.Kept(made))) } catch (_: IOException) {}
        this
    }

    /**
     * Gives a session that began with a [token] keys of its own. The permanent one is kept before the server hears of it: if the
     * answer gets lost, asking again with the same key finds out, and doesn't leave a key behind that nobody has.
     */
    suspend fun upgrade(user: Long, token: String, plain: Boolean): Unit = withContext(Dispatchers.Default) {
        val ring = ring(); val request = RealtimeV3Request(auth_upgrade_session = AuthUpgradeSessionRequest(bearer_token = token))
        val staged = keys.load()?.takeIf { it.user == user }?.permanent
        var permanent = staged
        val answer = staged?.let { line().orClose { use(it.key, it.salt, null); try { invoke(request).also { close() } } catch (_: KeyRefused) { null } } }
            ?: line().orClose {
                // None yet, or one the server has forgotten.
                permanent = SecureKeys.Kept(agree(ring, temporary = false)); keys.keep(SecureKeys(user, null, permanent))
                invoke(request).also { close() }
            }
        val said = answer.auth_upgrade_session ?: throw Broken("no answer to this")
        said.declined?.let { throw Declined(it.reason.name) }
        val session = said.authorized?.takeIf { it.user?.id == user }?.account_session_id ?: throw if (said.not_bound != null) Declined("NOT_BOUND") else Broken("someone else")
        need(session > 0, "no session")
        line().orClose {
            val temporary = agree(ring, temporary = true); bind(permanent!!.key)
            val me = invoke(RealtimeV3Request(rpc = RpcCall(method = Method.GET_ME, getMe = GetMeInput())))
            need(me.rpc_result?.getMe?.user?.id == user, "someone else")
            keys.keep(SecureKeys(user, session, permanent!!, SecureKeys.Kept(temporary), plain)); close()
        }
    }
}

/** The server doesn't want this session on V3 now. [message] is its reason's name. */
internal class Declined(why: String) : IOException(why)

private class SecurePipe(private val line: Line, private val messages: Channel<ServerProtocolMessage>, private val ticks: () -> Long) : Pipe {
    override val incoming get() = messages
    private val talk = line.talk!!
    @Volatile private var dueSince: Long? = null

    init {
        line.ended.invokeOnCompletion { if (line.why is SessionOver) messages.trySend(OVER); messages.close() }
    }

    override fun close() = line.close()

    override fun send(message: ClientMessage): Boolean {
        if (talk.due) {
            // A new key takes a new connection. What was asked already can still be answered, but nothing new is asked, and we don't wait for ever.
            val since = dueSince ?: ticks().also { dueSince = it }
            if (talk.idle || ticks() - since > 30_000) { close(); return false }
            if (message.rpc_call != null) return false
        }
        message.ping?.let { ping -> return talk.ping(ping.nonce) { said -> if (said.isSuccess) messages.trySend(ServerProtocolMessage(pong = Pong(ping.nonce))) } }
        message.rpc_call?.let { call ->
            return talk.invoke(RealtimeV3Request(rpc = call)) { said ->
                val answer = said.getOrNull()
                val back = answer?.rpc_result?.let { ServerProtocolMessage(rpc_result = it.copy(req_msg_id = message.id)) } ?: answer?.rpc_error?.let { ServerProtocolMessage(rpc_error = it.copy(req_msg_id = message.id)) }
                if (back != null) messages.trySend(back) else close()
            }
        }
        // The greeting was said when the line was opened, and its answer is waiting in [incoming].
        return true
    }
}

/** What Connection understands as: this session is over. */
internal val OVER = ServerProtocolMessage(connection_error = ConnectionError(reason = ConnectionError.Reason.SESSION_REVOKED))
