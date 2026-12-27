package chat.inline.core.engine.secure

import chat.inline.core.Session
import chat.inline.core.engine.Pipe
import chat.inline.core.engine.PlainTransport
import chat.inline.core.engine.Transport
import chat.inline.protocol.ClientMessage
import chat.inline.protocol.ServerProtocolMessage
import chat.inline.protocol.TransportPreference
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.OkHttpClient
import java.io.IOException

/**
 * V3 once this phone has keys for it, and V2 with the token until then. The rules are the iPhone app's:
 * getting keys never gets in the way of a connection, V3 that doesn't work in time gives way to V2 for five minutes, and the server can ask for V2.
 */
class ChoosingTransport internal constructor(
    private val session: Session,
    private val keys: Keys,
    /** Our own words about which one is used and why, for the log. */
    private val note: (String) -> Unit,
    private val ticks: () -> Long,
    private val secure: SecureTransport,
    plain: ((ServerProtocolMessage) -> Unit) -> Transport,
) : Transport {
    /** [server]: as in `https://…`. [debug]: a server on this computer may say itself which keys it has. [ticks]: milliseconds that never jump, also not while the phone sleeps. */
    constructor(http: OkHttpClient, server: String, session: Session, keys: Keys, debug: Boolean, note: (String) -> Unit = {}, ticks: () -> Long = { System.nanoTime() / 1_000_000 }) : this(
        session, keys, note, ticks,
        SecureTransport(http, server.replaceFirst("http", "ws") + "/realtime/v3", keys, { serverKeys(http, server, debug) }, ticks),
        { hear -> PlainTransport(http, server.replaceFirst("http", "ws") + "/realtime", hear) },
    )

    private val plain = plain { message ->
        message.connection_open?.let { wantsPlain = it.upgraded_session_transport == TransportPreference.TRANSPORT_PREFERENCE_LEGACY; welcomes.trySend(Unit) }
    }
    /** What the server said last, or null when it hasn't said anything since the app started. */
    @Volatile private var wantsPlain: Boolean? = null
    private val welcomes = Channel<Unit>(Channel.CONFLATED)
    private var secureAgain = Long.MIN_VALUE
    private var upgradeAgain = Long.MIN_VALUE

    override suspend fun open(): Pipe {
        val kept = try { keys.load()?.takeIf { it.session != null } } catch (_: IOException) { note("the keys can't be read now"); null }
        if (kept != null && !(wantsPlain ?: kept.plain) && ticks() >= secureAgain) try {
            // Kept out here: time can run out just as it opened.
            var pipe: Pipe? = null; var answered = false
            try { withTimeoutOrNull(IN_TIME) { pipe = secure.open(kept); answered = true } } catch (cancelled: CancellationException) { pipe?.close(); throw cancelled }
            pipe?.let { note("V3"); return it }
            if (answered) { wantsPlain = true; remember(); note("the server asks for V2") } else fallBack("too slow")
        } catch (_: SessionOver) { return over() } catch (trouble: IOException) { fallBack("${trouble.javaClass.simpleName}: ${trouble.message}") }
        return plain.open().also { note("V2") }
    }

    private fun fallBack(why: String) { secureAgain = ticks() + LATER; note("V3 failed, $why") }

    /** Runs beside the connection, as long as that. After V2 has welcomed us it gets the keys for V3, which the next connection uses. */
    suspend fun prepare() {
        for (welcome in welcomes) {
            try {
                if (keys.load()?.session != null) { remember(); continue }
                if (ticks() < upgradeAgain) continue
                withTimeoutOrNull(UPGRADE_IN) { secure.upgrade(session.user, session.token, wantsPlain == true); note("keys for V3") } ?: note("no keys for V3: too slow")
            } catch (declined: Declined) { note("no keys for V3: ${declined.message}") } catch (trouble: IOException) { note("no keys for V3, ${trouble.javaClass.simpleName}: ${trouble.message}") }
            upgradeAgain = ticks() + LATER
        }
    }

    /** So that the next start goes by it too. */
    private suspend fun remember() {
        val plain = wantsPlain ?: return
        try { keys.load()?.takeIf { it.plain != plain }?.let { keys.keep(it.with(plain = plain)) } } catch (_: IOException) {}
    }

    /** Not a failure to connect: the server answered, and it was the last answer. */
    private fun over() = object : Pipe {
        override val incoming = Channel<ServerProtocolMessage>(1).apply { trySend(OVER); close() }
        override fun send(message: ClientMessage) = true
        override fun close() {}
    }

    private companion object {
        /** Connection waits ten seconds in all, and V2 needs some of them. */
        const val IN_TIME = 6_000L
        const val UPGRADE_IN = 20_000L
        const val LATER = 300_000L
    }
}
