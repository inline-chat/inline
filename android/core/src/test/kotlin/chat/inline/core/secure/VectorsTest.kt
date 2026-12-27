package chat.inline.core.secure

import chat.inline.core.engine.secure.*
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull

/** The same inputs and outputs that the TypeScript, Swift and Rust clients are tested with, read from where they are. */
class VectorsTest {
    private val all = Json.parseToJsonElement(File(System.getProperty("inline.vectors")).readText()) as JsonObject
    private fun JsonElement?.at(name: String) = (this as JsonObject).getValue(name)
    private fun JsonElement?.hex(name: String) = at(name).jsonPrimitive.content.hexToByteArray()
    private fun JsonElement?.list(name: String) = (at(name) as JsonArray).toList()
    private fun count(size: Int, from: Int = 0) = ByteArray(size) { (from + it).toByte() }
    private fun assertSame(right: ByteArray, made: ByteArray, what: String? = null) = assertEquals(right.toHexString(), made.toHexString(), what)

    /** Hands out what the vector's client drew, and complains when we want another amount. */
    private class Known(vector: JsonElement) : (Int) -> ByteArray {
        private val left = ArrayDeque(((vector as JsonObject).getValue("clientRandomCalls") as JsonArray).map { (it as JsonObject).getValue("hex").jsonPrimitive.content.hexToByteArray() })
        val used get() = left.isEmpty()
        override fun invoke(size: Int) = left.removeFirst().also { assertEquals(it.size, size) }
    }

    @Test fun `whole handshakes`() = runBlocking {
        for ((name, vector) in all.at("handshakeTranscripts") as JsonObject) {
            val server = ServerKey(vector.hex("rsaModulusHex"), vector.hex("rsaExponentHex")); assertEquals(vector.at("rsaFingerprint").jsonPrimitive.long, server.fingerprint)
            val asked = vector.list("requestHex").map { it.jsonPrimitive.content }; val answers = vector.list("responseHex").map { it.jsonPrimitive.content.hexToByteArray() }
            var step = 0; val known = Known(vector); val temporary = vector.at("temporary").jsonPrimitive.content == "true"
            val made = agree(listOf(server), temporary, known) { body -> assertEquals(asked[step], body.toHexString(), "$name, step $step"); answers[step++] }
            assertEquals(3, step); assertEquals(true, known.used)
            assertSame(vector.hex("authKeyHex"), made.key.bytes); assertSame(vector.hex("authKeyIdHex"), made.key.id)
            assertEquals(vector.at("serverSalt").jsonPrimitive.long, made.salt); assertEquals((vector as JsonObject)["expiresAt"]?.jsonPrimitive?.long, made.expires?.toLong())
        }
    }

    /** Each byte of each answer is there for a reason: with any of them changed there is no key. */
    @Test fun `a handshake with a changed answer fails`() = runBlocking {
        val vector = all.at("handshakeTranscripts").at("temporary"); val server = ServerKey(vector.hex("rsaModulusHex"), vector.hex("rsaExponentHex"))
        val answers = vector.list("responseHex").map { it.jsonPrimitive.content.hexToByteArray() }
        suspend fun with(step: Int, answer: ByteArray) { var now = 0; agree(listOf(server), true, Known(vector)) { val i = now++; if (i == step) answer else answers[i] } }
        for (step in 0..2) {
            for (at in answers[step].indices step if (step == 1) 37 else 1) {
                val changed = answers[step].copyOf().also { it[at] = (it[at].toInt() xor 1).toByte() }
                // The number to split and the server's own nonce are not vouched for: with another one the vector's dice don't fit any more, or the next answer doesn't.
                if (step == 0) assertFailsWith<Throwable>("byte $at") { with(step, changed) } else assertFailsWith<Broken>("step $step, byte $at") { with(step, changed) }
            }
            for (size in answers[step].indices step if (step == 1) 37 else 1) assertFailsWith<Broken>("step $step, $size bytes") { with(step, answers[step].copyOf(size)) }
        }
    }

    @Test fun `RSA and the numbers around it`() {
        val v = all.at("rsaPad"); val server = ServerKey(v.hex("rsaModulusHex"), v.hex("rsaExponentHex")); val drawn = ArrayDeque(listOf(count(128, 0x80), count(32, 0x20)))
        assertSame(v.hex("rsaEncryptedHex"), server.encrypt(count(64)) { drawn.removeFirst() })
        val filled = count(64) + count(128, 0x80); val key = count(32, 0x20); assertSame(v.hex("dataWithPaddingHex"), filled)
        val hashed = filled.reversedArray() + sha256(key, filled); assertSame(v.hex("dataWithHashHex"), hashed)
        val sealed = igeEncrypt(hashed, key, ByteArray(32)); assertSame(v.hex("aesEncryptedHex"), sealed); assertSame(hashed, igeDecrypt(sealed, key, ByteArray(32)))
        assertSame(v.hex("keyAesEncryptedHex"), (key xor sha256(sealed)) + sealed)
        val (dhKey, dhIv) = between(count(32), count(16, 0xf0)); assertSame(v.hex("temporaryAesKeyHex"), dhKey); assertSame(v.hex("temporaryAesIvHex"), dhIv)
        val inner = count(43, 0x40); assertSame(v.hex("dhEncryptedInnerHex"), igeEncrypt(sha1(inner) + inner + byteArrayOf(0xaa.toByte()), dhKey, dhIv))
    }

    @Test fun `records, both ways and with any filling`() {
        val v = all.at("encryptedRecords"); val c = v.at("clientToServer"); val key = AuthKey(c.hex("authKeyHex")); val at = 1_700_000_000L shl 32
        val record = Record(0x0102030405060708, 0x1112131415161718, at or 4, 1, c.hex("bodyHex"))
        val sealed = key.seal(record, c.hex("paddingHex")); assertSame(c.hex("recordHex"), sealed); assertSame(c.hex("msgKeyHex"), sealed[8..23])
        assertSame(record.body, key.open(sealed, byServer = false).body)
        val heard = key.open(v.hex("serverToClientHex")); assertEquals(listOf(record.salt, record.session, at or 1, 1L), listOf(heard.salt, heard.session, heard.id, heard.seq.toLong())); assertSame(all.at("applicationObjects").hex("updateHex"), heard.body)
        for ((name, id) in listOf("minimumPaddingHex" to 4L, "maximumPaddingHex" to 8L)) key.open(v.hex(name), byServer = false).let { assertEquals(listOf(1L, 2L, at or id), listOf(it.salt, it.session, it.id)) }
        val drawn = ArrayDeque(listOf(ByteArray(16) { 0x11 }, ByteArray(8) { 0x22 })); val temporary = AuthKey(ByteArray(256) { (255 - key.bytes[it]).toByte() })
        assertSame(all.hex("bindingProofHex"), key.vouchFor(temporary, 123, at or 4, 456, 1_700_086_400) { drawn.removeFirst() })
    }

    @Test fun `the frames around them`() {
        val v = all.at("tl"); val plain = { Carrier(aes("CTR", 1, ByteArray(32), ByteArray(16)), aes("CTR", 2, ByteArray(32), ByteArray(16))) }; val clear = { bytes: ByteArray -> aes("CTR", 2, ByteArray(32), ByteArray(16)).update(bytes) }
        assertSame(v.hex("abridgedShortHex"), clear(plain().wrap(byteArrayOf(1, 2, 3, 4)))); assertSame(v.hex("abridgedLongHeaderHex"), clear(plain().wrap(ByteArray(508)))[0..3])
        for (size in listOf(4, 504, 508, 70_000)) assertContentEquals(count(size), plain().run { unwrap(wrap(count(size))) })
        assertNull(plain().unwrap(clear(byteArrayOf(0x80.toByte(), 1, 2, 3))))
        for (bad in listOf(byteArrayOf(0, 0, 0, 0), byteArrayOf(2, 1, 2, 3, 4), byteArrayOf(1, 1, 2, 3, 4, 5), byteArrayOf(1))) assertFailsWith<Broken> { plain().unwrap(clear(bad)) }
        val start = v.hex("obfuscatedRandomHeaderHex"); assertSame(v.hex("obfuscatedWireHeaderHex"), Carrier.start { start }.first)
        assertEquals(true, Carrier.looksLikeSomethingElse("GET ".toByteArray() + ByteArray(60) { 1 })); assertEquals(true, Carrier.looksLikeSomethingElse(byteArrayOf(1, 2, 3, 4) + ByteArray(60)))
    }

    @Test fun `messages of the protocol itself`() {
        val app = all.at("applicationObjects"); val service = all.at("serviceObjects"); val payload = app.hex("rawProtobufPayloadHex")
        val invoke = pack(Talk.INVOKE, Talk.LAYER, sized(payload)); assertSame(app.hex("invokeHex"), invoke)
        assertSame(app.hex("resultHex"), pack(Talk.APP_RESULT, sized(payload))); assertSame(app.hex("updateHex"), pack(Talk.UPDATE, sized(payload)))
        assertSame(service.hex("msgsAckHex"), Talk.receipt(listOf(4, 8))); assertSame(service.hex("containerHex"), Talk.container(4, 1, invoke, 8, 0, Talk.receipt(listOf(4))))
        assertSame(service.hex("badMsgNotificationHex"), pack(Talk.BAD_MESSAGE, 4L, 1, 20))
        val packed = service.hex("gzipPackedRpcResultHex"); assertEquals(Talk.RESULT, packed.int(0)); assertEquals(24, packed.long(4)); assertSame(service.hex("gzipPackedInnerResultHex"), unpacked(packed.copyOfRange(12, packed.size)))
        val shake = all.at("handshakeObjects"); assertSame(shake.hex("serverDhParamsFailHex").let { it[36..51] }, sha1(count(32, 0x80))[4..19])
    }

    @Test fun `texts of any length, and nothing after or between`() {
        for (size in listOf(0, 1, 2, 3, 253, 254, 255, 256, 70_000)) Reader(sized(count(size))).run { assertContentEquals(count(size), sized()); end() }
        for (bad in listOf("", "05010203", "ff000000", "0101ff00", "fe0100", "01")) assertFailsWith<Broken>(bad) { Reader(bad.hexToByteArray()).sized() }
    }

    @Test fun `riddles and unsafe numbers`() {
        fun solve(n: Long) = split(n.toBigInteger().toByteArray(), dice).let { it.first.number.toLong() to it.second.number.toLong() }
        assertEquals(1229739323L to 1402015859L, solve(1229739323L * 1402015859L)); assertEquals(2L to 7L, solve(14)); assertEquals(3L to 5L, solve(15)); assertEquals(3L to 3L, solve(9))
        // The largest one below 2^63 with two primes near its root, and a prime, which nobody can split.
        assertEquals(3037000453L to 3037000493L, solve(3037000453L * 3037000493L)); assertFailsWith<Broken> { solve(9223372036854775783L) }
        for (bad in listOf(ByteArray(0), byteArrayOf(3), ByteArray(9) { 1 }, ByteArray(8) { -1 })) assertFailsWith<Broken> { split(bad, dice) }
        assertEquals(true, isPrime(PRIME) && isPrime(PRIME.shiftRight(1))); assertEquals(false, isPrime(PRIME + 2.toBigInteger()))
    }

    @Test fun `the server's keys`() {
        assertEquals(listOf(-8339382514522710386, -3957383261870667958), PINNED.map { it.fingerprint })
        val file = File(System.getProperty("inline.vectors")).parentFile.parentFile.resolve("trust-roots/inline-protocol-production.json").readText().trim().removePrefix("{")
        fun said(change: (String) -> String = { it }) = change("""{"protocol":"Inline Protocol","protocolVersion":1,"applicationContract":"Realtime V3","applicationContractVersion":3,"status":"ready","websocketPath":"/realtime/v3",$file""")
        assertEquals(PINNED.map { it.modulus.toHexString() }, readServerKeys(said()).map { it.modulus.toHexString() })
        for ((a, b) in listOf("Inline Protocol" to "Other", "\"ready\"" to "\"off\"", "/v3" to "/v4", "-8339382514522710386" to "-8339382514522710385", "y4mC" to "y4mD", "Version\":3" to "Version\":4")) assertFailsWith<Broken>(a) { readServerKeys(said { it.replace(a, b) }) }
    }
}
