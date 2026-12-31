package chat.inline.core.secure

import chat.inline.core.engine.secure.*
import chat.inline.protocol.RealtimeV3Request
import chat.inline.protocol.RealtimeV3Response
import chat.inline.protocol.RealtimeV3Update
import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcResult
import chat.inline.protocol.ServerMessage
import chat.inline.protocol.Update
import chat.inline.protocol.UpdatesPayload
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.zip.GZIPOutputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/** One side of a [Talk], with the other side played by hand. */
class TalkTest {
    private val key = AuthKey(ByteArray(256) { (it * 7).toByte() })
    private val start = 1_700_000_000L
    private var ticks = 5_000L
    private val sent = ArrayList<Record>()
    private val heard = ArrayList<Long>()
    private var alive = true

    private fun talk(time: Long = start * 1000, expires: Int? = null) =
        Talk(key, 77, expires, time, { ticks }, dice, { sent += key.open(it, byServer = false); alive }, { update -> heard += update.message!!.update!!.updates.single().seq!!.toLong() })

    /** The talk's session, from what it says. */
    private fun Talk.session(): Long { ping(1) {}; return sent.removeLast().session }
    private fun id(second: Long, n: Int = 1) = start + second shl 32 or (n * 4L + 1)
    private fun update(seq: Int) = pack(Talk.UPDATE, sized(RealtimeV3Update(message = ServerMessage(update = UpdatesPayload(updates = listOf(Update(seq = seq))))).encode()))
    private fun result(asked: Long, body: ByteArray = pack(Talk.APP_RESULT, sized(RealtimeV3Response(rpc_result = RpcResult()).encode()))) = pack(Talk.RESULT, asked, body)
    private fun Talk.hear(session: Long, id: Long, body: ByteArray, salt: Long = 77, seq: Int = 1, byServer: Boolean = true, change: (ByteArray) -> Unit = {}) =
        receive(key.seal(Record(salt, session, id, seq, body), dice(filling(body.size)), byServer).also(change))
    private fun Talk.ask(answers: MutableList<Any> = ArrayList()): MutableList<Any> { invoke(RealtimeV3Request(rpc = RpcCall())) { answers += it.fold({ "answer" }, { it }) }; return answers }
    private fun refuse(record: Record, why: Int, salt: Long? = null) = if (salt == null) pack(Talk.BAD_MESSAGE, record.id, record.seq, why) else pack(Talk.BAD_SALT, record.id, record.seq, why, salt)

    @Test fun `a packet with any byte changed is refused`() {
        val talk = talk(); val session = talk.session(); val size = 24 + 32 + update(1).let { it.size + filling(it.size) }
        for (at in 0 until size) assertFailsWith<Broken>("byte $at") { talk.hear(session, id(0), update(1)) { it[at] = (it[at].toInt() xor 0x10).toByte() } }
        for (cut in listOf(0, 8, 24, 71, size - 16, size - 1)) assertFailsWith<Broken>("$cut bytes") { talk.receive(key.seal(Record(77, session, id(0), 1, update(1)), dice(filling(update(1).size)), true).copyOf(cut)) }
        assertEquals(emptyList(), heard); talk.hear(session, id(0), update(1)); assertEquals(listOf(1L), heard)
    }

    @Test fun `a packet for another session, or from ourselves, or with a wrong salt or number, is refused`() {
        val talk = talk(); val session = talk.session()
        assertFailsWith<Broken> { talk.hear(session + 1, id(0), update(1)) }
        assertFailsWith<Broken> { talk.hear(session, id(0), update(1), byServer = false) }
        assertFailsWith<Broken> { talk.hear(session, start shl 32 or 4, update(1)) }
        assertFailsWith<Broken> { talk.hear(session, id(0), update(1), seq = -1) }
        assertFailsWith<Broken> { talk.hear(session, id(1), update(1), salt = 78) }
        assertFailsWith<Broken> { talk.receive(AuthKey(ByteArray(256)).seal(Record(77, session, id(2), 1, update(1)), dice(filling(update(1).size)), true)) }
        assertEquals(emptyList(), heard)
    }

    @Test fun `what comes twice counts once, also much later, and in another order is fine`() {
        val talk = talk(); val session = talk.session()
        talk.hear(session, id(5), update(5)); talk.hear(session, id(3), update(3)); talk.hear(session, id(4), update(4)); talk.hear(session, id(3), update(3)); talk.hear(session, id(5), update(5))
        assertEquals(listOf(5L, 3L, 4L), heard)
        // After a thousand others both have been forgotten, and are too old by that alone.
        for (n in 1..Talk.REMEMBER) talk.hear(session, id(10, n), update(100)); heard.clear()
        talk.hear(session, id(3), update(3)); talk.hear(session, id(9), update(9)); assertEquals(emptyList(), heard)
        talk.hear(session, id(11), update(11)); assertEquals(listOf(11L), heard)
    }

    @Test fun `one that was held back doesn't turn the clock or the salt back`() {
        val talk = talk(); val session = talk.session()
        talk.hear(session, id(1000), pack(Talk.NEW_SESSION, 0L, 0L, 90L)); talk.hear(session, id(10), pack(Talk.NEW_SESSION, 0L, 0L, 80L))
        talk.ask(); assertEquals(90, sent.last().salt); assertEquals(start + 1000, sent.last().id ushr 32)
    }

    @Test fun `numbers rise, and fit what the server expects`() {
        val talk = talk(); talk.ping(1) {}; repeat(3) { talk.ask() }; talk.ping(2) {}; ticks -= 4_000; talk.ask()
        assertEquals(listOf(0, 1, 3, 5, 6, 7), sent.map { it.seq }); assertEquals(sent.map { it.id }.sorted().distinct(), sent.map { it.id }); assertTrue(sent.all { it.id and 3 == 0L && it.id.toInt() != 0 })
    }

    @Test fun `a phone whose clock is wrong is corrected, and asks again`() {
        for (wrong in listOf(-3_600_000L, 3_600_000L)) {
            sent.clear(); val talk = talk(time = start * 1000 + wrong); val answers = talk.ask(); val first = sent.single()
            talk.hear(first.session, id(0), refuse(first, if (wrong < 0) 16 else 17), seq = 0); val again = sent.last()
            assertTrue(again.id ushr 32 in start - 1..start + 31, "${(again.id ushr 32) - start}"); assertEquals(1, first.seq); assertEquals(3, again.seq)
            assertEquals(first.body.toHexString(), again.body.toHexString())
            talk.hear(first.session, id(1), result(first.id)); assertEquals(0, answers.size)
            talk.hear(first.session, id(2), result(again.id)); assertEquals(listOf<Any>("answer"), answers)
        }
    }

    @Test fun `a new salt is taken and the question asked again`() {
        val talk = talk(); val answers = talk.ask(); val first = sent.single()
        talk.hear(first.session, id(0), refuse(first, 48, salt = 88), salt = 88, seq = 0); assertEquals(88, sent.last().salt); assertNotEquals(first.id, sent.last().id)
        talk.hear(first.session, id(1), result(sent.last().id), salt = 88); assertEquals(listOf<Any>("answer"), answers)
    }

    @Test fun `a refusal that can't be put right ends it`() {
        val talk = talk(); talk.ask(); val first = sent.single()
        for ((n, body) in listOf(refuse(first, 32), refuse(first, 48), refuse(first, 16, salt = 1), pack(Talk.BAD_MESSAGE, first.id, first.seq + 2, 16)).withIndex()) assertFailsWith<Broken>("$n") { talk.hear(first.session, id(n.toLong()), body) }
        // About something nobody waits for.
        talk.hear(first.session, id(9), pack(Talk.BAD_MESSAGE, 12L, 0, 16))
        assertFailsWith<Broken> { repeat(9) { talk.hear(first.session, id(10L + it), refuse(sent.last(), 16)) } }
    }

    @Test fun `receipts travel with a question, or alone after a while`() {
        val talk = talk(); val session = talk.session()
        talk.hear(session, id(1), update(1)); talk.hear(session, id(2), pack(Talk.PONG, 1L, 1L), seq = 2); assertEquals(0, sent.size)
        val answers = talk.ask(); val around = sent.single(); val inside = Reader(around.body)
        assertEquals(listOf(Talk.CONTAINER, 2), listOf(inside.int(), inside.int())); val asked = inside.long(); assertEquals(1, inside.int()); val question = inside.raw(inside.int()); assertEquals(Talk.INVOKE, question.int(0))
        assertTrue(inside.long() in asked + 1 until around.id); assertEquals(around.seq, inside.int()); assertEquals(Talk.receipt(listOf(id(1))).toHexString(), inside.raw(inside.int()).toHexString()); inside.end()
        // Refused, it is the question alone that goes out again.
        talk.hear(session, id(3), refuse(around, 16), seq = 2); val alone = sent.last(); assertEquals(Talk.INVOKE, alone.body.int(0))
        talk.hear(session, id(4), result(alone.id), seq = 2); assertEquals(listOf<Any>("answer"), answers); sent.clear()
        repeat(15) { talk.hear(session, id(5, it + 1), update(1)) }; assertEquals(0, sent.size); talk.hear(session, id(6), update(1)); assertEquals(16, sent.single().body.int(8)); sent.clear()
        talk.hear(session, id(7), update(1)); ticks += 30_000; talk.ping(3) {}; assertEquals(listOf(Talk.RECEIPT, Talk.PING), sent.map { it.body.int(0) })
    }

    @Test fun `answers can be packed, but not without end`() {
        val zip = { size: Int -> ByteArrayOutputStream().also { out -> GZIPOutputStream(out).use { it.write(pack(Talk.APP_RESULT, sized(RealtimeV3Response(rpc_result = RpcResult()).encode())) + ByteArray(size)) } }.toByteArray() }
        val talk = talk(); val answers = talk.ask(); talk.hear(sent.last().session, id(1), result(sent.last().id, pack(GZIP, sized(zip(0))))); assertEquals(listOf<Any>("answer"), answers)
        talk.ask(); val asked = Reader(sent.last().body, 8).long(); assertFailsWith<Broken> { talk.hear(sent.last().session, id(2), result(asked, pack(GZIP, sized(zip(LARGEST))))) }
    }

    @Test fun `trouble on the server is an answer too`() {
        val talk = talk(); val answers = ArrayList<RealtimeV3Response>(); talk.invoke(RealtimeV3Request(rpc = RpcCall())) { answers += it.getOrThrow() }
        talk.hear(sent.last().session, id(1), result(sent.last().id, pack(Talk.ERROR, 503, sized("busy".toByteArray())))); assertEquals(503, answers.single().rpc_error?.code)
    }

    @Test fun `a pong has to be for our ping`() {
        val talk = talk(); val pongs = ArrayList<Boolean>(); talk.ping(5) { pongs += it.isSuccess }; val ping = sent.single()
        talk.hear(ping.session, id(1), pack(Talk.PONG, 4L, 5L)); assertEquals(0, pongs.size); talk.hear(ping.session, id(2), pack(Talk.PONG, ping.id, 5L)); assertEquals(listOf(true), pongs)
        talk.ping(6) {}; assertFailsWith<Broken> { talk.hear(ping.session, id(3), pack(Talk.PONG, sent.last().id, 7L)) }
    }

    @Test fun `a temporary key is due after four fifths of its day, by the server's clock`() {
        val talk = talk(time = 0, expires = start.toInt() + DAY); val session = talk.session(); assertFalse(talk.due)
        talk.hear(session, id(0), update(1)); ticks += DAY * 800L - 1; assertFalse(talk.due); ticks += 1; assertTrue(talk.due); assertFalse(talk().due)
    }

    @Test fun `when the connection is gone every question hears of it, also a later one`() {
        val talk = talk(); val answers = talk.ask(); val why = IOException("gone"); talk.lost(why); talk.lost(IOException("twice")); talk.ask(answers); assertEquals(listOf<Any>(why, why), answers)
    }

    @Test fun `half a message is refused like a wrong one, whatever it is`() {
        val talk = talk(); val session = talk.session(); var n = 0; talk.ask(); val asked = sent.last()
        for (whole in listOf(result(asked.id), update(1), refuse(asked, 16), refuse(asked, 48, salt = 1), pack(Talk.PONG, asked.id, 5L), pack(Talk.NEW_SESSION, 1L, 2L, 77L), pack(GZIP, sized(ByteArray(8))), pack(0x12345678)))
            for (size in 0 until whole.size step 4) try { talk.hear(session, id(n++.toLong()), whole.copyOf(size)) } catch (_: IOException) {}
    }

    @Test fun `nothing secret in words`() {
        val keys = SecureKeys(7, 8, SecureKeys.Kept(key, 9), SecureKeys.Kept(key, 10, 11), plain = true)
        assertEquals("SecureKeys(7)AuthKeyRecord", "$keys${keys.permanent.key}${Record(1, 2, 3, 4, ByteArray(4))}")
        val back = SecureKeys.from(keys.bytes())!!; assertEquals(keys.bytes().toHexString(), back.bytes().toHexString()); assertEquals(listOf<Any?>(7L, 8L, 11, true), listOf(back.user, back.session, back.temporary?.expires, back.plain))
        SecureKeys(7, null, SecureKeys.Kept(key, 9)).let { assertEquals(null, SecureKeys.from(it.bytes())!!.session); assertEquals(null, SecureKeys.from(it.bytes().copyOf(50))) }
    }
}
