package chat.inline.core.engine.secure

import chat.inline.protocol.RealtimeV3Request
import chat.inline.protocol.RealtimeV3Response
import chat.inline.protocol.RealtimeV3Update
import chat.inline.protocol.RpcError
import java.io.IOException
import java.util.TreeSet

/**
 * What is said over one connection under one key: every message has a number that rises with the server's time, and is answered,
 * or refused with a reason that says what to correct. Knows no socket. It throws when the server breaks the rules, and the connection has to end then.
 */
internal class Talk(
    private val key: AuthKey,
    /** A number that goes with every message and that the server changes now and then. */
    private var salt: Long,
    /** In the server's seconds, for a temporary key. */
    private val expires: Int?,
    /** What time it is for the server, in milliseconds. The phone's own idea is good enough to begin with: the server corrects it. */
    private var time: Long,
    /** Milliseconds that never jump. */
    private val ticks: () -> Long,
    private val dice: Dice,
    /** False when the connection is gone. */
    private val out: (ByteArray) -> Boolean,
    private val heard: (RealtimeV3Update) -> Unit,
) {
    /** [body] is made again when the message has to go out under another number. */
    private class Asked(val content: Boolean, val since: Long, val body: (Long) -> ByteArray, val answer: (Result<ByteArray>) -> Unit) {
        var id = 0L; var seq = 0; var tries = 0
        /** The message around it, when it didn't go alone. */
        var around: Long? = null; var aroundSeq = 0
    }

    /** Names this connection. The server refuses a message that was meant for another one, and so do we. */
    private val session = dice.long()
    private var timeAt = ticks()
    private var last = 0L
    private var said = 0
    private val asked = HashMap<Long, Asked>()
    private val receipts = ArrayList<Long>(); private var receiptsSince = 0L
    private val seen = TreeSet<Long>(); private var newest = 0L; private var saltFrom = 0L
    private var gone: IOException? = null

    private fun now() = time + ticks() - timeAt

    /** 80 % of a temporary key's day is over: time for a new one, long before the server stops taking this one. */
    @get:Synchronized val due get() = expires != null && now() >= (expires - DAY / 5) * 1000L
    @get:Synchronized val idle get() = asked.isEmpty()

    // ---- asking

    /** [answer] is called once, unless nothing comes for a minute. It must not wait for anything. False when the connection is gone. */
    fun invoke(request: RealtimeV3Request, answer: (Result<RealtimeV3Response>) -> Unit): Boolean {
        val body = pack(INVOKE, LAYER, sized(request.encode()))
        return ask(true, { body }) { said -> answer(said.mapCatching(::response)) }
    }

    fun ping(number: Long, answer: (Result<Unit>) -> Unit) = ask(false, { pack(PING, number) }) { said -> answer(said.map {}) }

    /** Lets this temporary key speak for the [permanent] one. */
    fun bind(permanent: AuthKey, answer: (Result<Unit>) -> Unit) = ask(true, { id ->
        val nonce = dice.long()
        pack(BIND, permanent.id, nonce, expires!!, sized(permanent.vouchFor(key, session, id, nonce, expires, dice)))
    }) { said -> answer(said.mapCatching { need(it.size == 4 && it.int(0) == TRUE, "the key was not accepted") }) }

    @Synchronized private fun ask(content: Boolean, body: (Long) -> ByteArray, answer: (Result<ByteArray>) -> Unit): Boolean {
        tidy()
        gone?.let { answer(Result.failure(it)); return false }
        return put(Asked(content, ticks(), body, answer))
    }

    private fun put(one: Asked): Boolean {
        one.id = nextId(); one.seq = nextSeq(one.content); one.around = null; asked[one.id] = one
        val body = one.body(one.id)
        if (receipts.isEmpty() || body.int(0) != INVOKE) return send(one.id, one.seq, body)
        // Receipts travel with the next question.
        val receipt = takeReceipts(); val receiptId = nextId(); val seq = nextSeq(false); val around = nextId()
        one.around = around; one.aroundSeq = seq
        return send(around, seq, container(one.id, one.seq, body, receiptId, seq, receipt))
    }

    private fun send(id: Long, seq: Int, body: ByteArray) = out(key.seal(Record(salt, session, id, seq, body), dice(filling(body.size))))

    /** The server's time and some chance, always rising. */
    private fun nextId(): Long {
        val now = now()
        var id = (now / 1000 shl 32) or ((now % 1000 shl 32) / 1000) or (dice(4).int(0).toLong() and 0x3fffffff shl 2) and 3L.inv()
        if (id <= last) id = last + 4
        if (id.toInt() == 0) id += 4
        return id.also { last = it }
    }

    /** Counts what has to be answered, twice. Odd for such a message itself. */
    private fun nextSeq(content: Boolean) = said * 2 + if (content) { said++; 1 } else 0

    // ---- hearing

    @Synchronized fun receive(packet: ByteArray) {
        val record = key.open(packet); need(record.session == session, "another session")
        // Someone on the way can send a packet again, also much later. What is too old to remember counts as seen.
        if (record.id in seen || seen.size == REMEMBER && record.id < seen.first()) return
        seen += record.id; if (seen.size > REMEMBER) seen.pollFirst()
        // Its own time is always right, but not that of one that was held back.
        if (record.id > newest) { newest = record.id; time = (record.id ushr 32) * 1000; timeAt = ticks() }
        val body = unpacked(record.body); need(body.size >= 4, "too short"); val kind = body.int(0)
        // The server always uses its own, also in telling us that ours is old or our clock is wrong. Anything else comes after that.
        need(record.salt == salt || kind == BAD_SALT || kind == NEW_SESSION || kind == BAD_MESSAGE, "wrong salt")
        if (record.seq and 1 == 1) { if (receipts.isEmpty()) receiptsSince = ticks(); receipts += record.id }
        when (kind) {
            RESULT -> { need(body.size >= 16, "too short"); asked.remove(body.long(4))?.let { it.answer(Result.success(unpacked(body.copyOfRange(12, body.size)))) } }
            UPDATE -> heard(RealtimeV3Update.ADAPTER.decode(Reader(body, 4).run { sized().also { end() } }))
            PONG -> {
                need(body.size == 20, "bad pong")
                asked.remove(body.long(4))?.let { need(!it.content && it.body(it.id).long(4) == body.long(12), "another pong"); it.answer(Result.success(body)) }
            }
            NEW_SESSION -> { need(body.size >= 28, "too short"); change(body.long(20), record.id) }
            BAD_MESSAGE, BAD_SALT -> refused(body, record.id)
            // Receipts for what we sent, and service messages from a newer server.
        }
        tidy()
    }

    private fun change(new: Long, by: Long) { if (by > saltFrom) { salt = new; saltFrom = by } }

    /** The server didn't take a message, and hasn't acted on it. Corrected, it goes out again. */
    private fun refused(body: ByteArray, by: Long) {
        need(body.size >= if (body.int(0) == BAD_SALT) 28 else 20, "too short")
        val id = body.long(4); val why = body.int(16)
        // Nobody waits for a receipt, or for what was given up.
        val one = asked[id] ?: asked.values.find { it.around == id } ?: return
        need(body.int(12) == if (id == one.id) one.seq else one.aroundSeq, "refused what was never sent")
        need((why == 48) == (body.int(0) == BAD_SALT) && why in setOf(16, 17, 48) && one.tries++ < 5, "refused for good: $why")
        if (why == 48) change(body.long(20), by)
        // We were ahead. Unless the numbers go back too, all that follow would be refused as well.
        if (why == 17) { val edge = ((by ushr 32) + 30) shl 32; if (last >= edge + (1L shl 32)) last = edge }
        asked.remove(one.id); put(one)
    }

    // ---- keeping tidy

    private fun tidy() {
        if (receipts.size >= 16 || receipts.isNotEmpty() && ticks() - receiptsSince >= 30_000) sendReceipts()
        // Whoever asked has given up by now.
        asked.values.removeAll { ticks() - it.since > 60_000 }
    }

    private fun takeReceipts(): ByteArray = receipt(receipts).also { receipts.clear() }

    /** The server keeps an answer until it hears that it came. */
    @Synchronized fun sendReceipts() { if (receipts.isNotEmpty() && gone == null) { val body = takeReceipts(); send(nextId(), nextSeq(false), body) } }

    @Synchronized fun lost(why: IOException) {
        if (gone != null) return
        gone = why
        asked.values.toList().also { asked.clear() }.forEach { it.answer(Result.failure(why)) }
    }

    internal companion object {
        /** What `RealtimeV3Request` and the like look like now. */
        const val LAYER = 3
        const val REMEMBER = 1000
        const val INVOKE = 0xeb7d4aa6.toInt(); const val APP_RESULT = 0xac3ddc54.toInt(); const val UPDATE = 0xdc412c98.toInt()
        const val RESULT = 0xf35c6d01.toInt(); const val ERROR = 0x2144ca19; const val NEW_SESSION = 0x9ec20908.toInt(); const val RECEIPT = 0x62d6b459
        const val BAD_MESSAGE = 0xa7eff811.toInt(); const val BAD_SALT = 0xedab447b.toInt(); const val PING = 0x7abe77ec; const val PONG = 0x347773c5
        const val CONTAINER = 0x73f1f8dc; const val BIND = 0xcdd42a05.toInt(); const val TRUE = 0x997275b5.toInt()

        fun receipt(ids: List<Long>) = pack(RECEIPT, 0x1cb5c415, ids.size, *ids.toTypedArray())
        fun container(id: Long, seq: Int, body: ByteArray, id2: Long, seq2: Int, body2: ByteArray) = pack(CONTAINER, 2, id, seq, body.size, body, id2, seq2, body2.size, body2)

        fun response(body: ByteArray): RealtimeV3Response = when (body.int(0)) {
            APP_RESULT -> RealtimeV3Response.ADAPTER.decode(Reader(body, 4).run { sized().also { end() } })
            // 503: too busy, nothing was done. 504: it was too late to tell. For whoever asked both are trouble that passes.
            ERROR -> { val code = Reader(body, 4).int(); RealtimeV3Response(rpc_error = RpcError(error_code = RpcError.Code.INTERNAL_ERROR, message = "HTTP $code", code = code)) }
            else -> throw Broken("no answer to this")
        }
    }
}
