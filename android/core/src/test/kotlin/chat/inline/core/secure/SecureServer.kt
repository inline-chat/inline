package chat.inline.core.secure

import chat.inline.core.engine.secure.*
import chat.inline.protocol.AuthAuthorized
import chat.inline.protocol.AuthUpgradeDeclined
import chat.inline.protocol.AuthUpgradeSessionResult
import chat.inline.protocol.ClientMessage
import chat.inline.protocol.ConnectionOpen
import chat.inline.protocol.GetMeResult
import chat.inline.protocol.Pong
import chat.inline.protocol.RealtimeV3Request
import chat.inline.protocol.RealtimeV3Response
import chat.inline.protocol.RealtimeV3Update
import chat.inline.protocol.RpcResult
import chat.inline.protocol.ServerMessage
import chat.inline.protocol.ServerProtocolMessage
import chat.inline.protocol.TransportPreference
import chat.inline.protocol.Update
import chat.inline.protocol.UpdatesPayload
import chat.inline.protocol.User
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.security.KeyPairGenerator
import java.security.interfaces.RSAPrivateKey
import java.security.interfaces.RSAPublicKey
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** The server's side of V3 and as much of V2 as is needed to start from, with switches for what can go wrong. */
internal class SecureServer {
    private val web = MockWebServer()
    val url get() = web.url("/").toString().removeSuffix("/")

    /** Keys it knows, by number. The permanent ones that belong to the session, and for the temporary ones which of those vouched for them. */
    val known = ConcurrentHashMap<String, AuthKey>(); val bound: MutableSet<String> = ConcurrentHashMap.newKeySet(); val vouched = ConcurrentHashMap<String, String>()
    val expires = ConcurrentHashMap<String, Int>()

    /** What happened, such as "V3 handshake" and "V3 ping". */
    val log = CopyOnWriteArrayList<String>()
    /** Cuts the connection instead of answering this many questions from now, those of a handshake included. */
    val cutAfter = AtomicInteger(Int.MAX_VALUE)
    @Volatile var silent = false; @Volatile var sessionOver = false; @Volatile var wantsPlain: Boolean? = null; @Volatile var declines: AuthUpgradeDeclined.Reason? = null
    /** Seconds that the server's clock is ahead of the phone's. */
    @Volatile var ahead = 0L
    @Volatile var salt = 4711L
    private val lines = CopyOnWriteArrayList<Line>()
    /** Connections under V3 that are open now. */
    val open = AtomicInteger()

    init {
        web.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = when (request.url.encodedPath) {
                "/realtime/v3" -> MockResponse.Builder().webSocketUpgrade(Line()).build()
                "/realtime" -> MockResponse.Builder().webSocketUpgrade(Plain()).build()
                else -> MockResponse(404)
            }
        }
        web.start()
    }

    fun close() { lines.forEach { it.socket?.close(1001, null) }; web.close() }
    fun cut() = lines.forEach { it.socket?.close(1001, null) }
    fun end(reason: String) = lines.forEach { it.socket?.close(4401, reason) }
    fun push(seq: Int) = lines.last().say(pack(Talk.UPDATE, sized(RealtimeV3Update(message = ServerMessage(update = UpdatesPayload(updates = listOf(Update(seq = seq))))).encode())), true)

    private fun open() = ConnectionOpen(upgraded_session_transport = wantsPlain?.let { if (it) TransportPreference.TRANSPORT_PREFERENCE_LEGACY else TransportPreference.TRANSPORT_PREFERENCE_V3 })

    inner class Plain : WebSocketListener() {
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            val message = ClientMessage.ADAPTER.decode(bytes)
            val back = if (message.connection_init != null) ServerProtocolMessage(connection_open = open()).also { log += "V2 ${message.connection_init!!.token}" } else ServerProtocolMessage(pong = Pong(message.ping?.nonce ?: 0))
            webSocket.send(back.encodeByteString())
        }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null) }
    }

    inner class Line : WebSocketListener() {
        var socket: WebSocket? = null
        private var carrier: Carrier? = null; private var key: AuthKey? = null
        private var session = 0L; private var last = 0L; private var said = 0; private var temporary = false; private var agreedAt = 0
        private var nonce = ByteArray(0); private val mine = dice(16); private var secret = ByteArray(0); private val exponent = dice(256).number

        override fun onOpen(webSocket: WebSocket, response: okhttp3.Response) { socket = webSocket; lines += this; open.incrementAndGet() }
        private val over = AtomicBoolean()
        private fun over() { if (over.compareAndSet(false, true)) open.decrementAndGet() }
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) { webSocket.close(1000, null); over() }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: okhttp3.Response?) = over()
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            if (silent) return
            val frame = bytes.toByteArray(); val on = carrier
            if (on == null) {
                val back = frame[0..55].reversedArray(); val into = aes("CTR", 2, frame[8..39], frame[40..55])
                need(into.update(frame)[56..59].all { it == 0xef.toByte() }, "not ours"); carrier = Carrier(aes("CTR", 1, back[0..31], back[32..47]), into); return
            }
            try { val packet = on.unwrap(frame)!!; if (packet.long(0) == 0L) shake(packet) else hear(packet) } catch (trouble: Exception) { log += "$trouble"; webSocket.close(1002, null) }
        }
        private fun send(packet: ByteArray) { socket!!.send(carrier!!.wrap(packet).toByteString()) }
        private fun now() = System.currentTimeMillis() + ahead * 1000

        private fun isCut() = (cutAfter.getAndDecrement() == 1).also { if (it) socket!!.close(1001, null) }

        private fun shake(packet: ByteArray) {
            if (isCut()) return
            val from = Reader(packet, 20)
            val back = when (from.int()) {
                0xbe7e8ef1.toInt() -> { nonce = from.raw(16); pack(0x05162463, nonce, mine, sized("17ed48941a08f981".hexToByteArray()), 0x1cb5c415, 2, 5L, SERVER.fingerprint) }
                0xd712e4be.toInt() -> {
                    from.raw(32); need(from.sized().toHexString() == "494c553b" && from.sized().toHexString() == "53911073" && from.long() == SERVER.fingerprint, "wrong split")
                    val block = from.sized().number.modPow(PRIVATE.privateExponent, PRIVATE.modulus).bytes(256); val sealed = block.copyOfRange(32, 256); val key = block[0..31] xor sha256(sealed)
                    val hashed = igeDecrypt(sealed, key, ByteArray(32)); val data = hashed[0..191].reversedArray(); need(same(hashed[192..223], sha256(key, data)), "wrong RSA")
                    val inner = Reader(data); temporary = inner.int() == 0x56fddf88; repeat(3) { inner.sized() }; need(same(inner.raw(32), nonce + mine), "wrong nonce"); secret = inner.raw(32)
                    need(inner.int() == 1 && (!temporary || inner.int() == DAY), "wrong centre")
                    val (k, iv) = between(secret, mine); val numbers = pack(0xb5890dba.toInt(), nonce, mine, 3, sized(PRIME.bytes(256)), sized(3.toBigInteger().modPow(exponent, PRIME).bytes(256)), (now() / 1000).toInt().also { agreedAt = it })
                    pack(0xd0e8075c.toInt(), nonce, mine, sized(igeEncrypt(sha1(numbers) + numbers + dice(-(20 + numbers.size) and 15), k, iv)))
                }
                0xf5045f1f.toInt() -> {
                    from.raw(32); val (k, iv) = between(secret, mine); val plain = igeDecrypt(from.sized(), k, iv); val inner = Reader(plain, 20); inner.int(); inner.raw(32); inner.long()
                    val made = AuthKey(inner.sized().number.modPow(exponent, PRIME).bytes(256)); need(same(plain[0..19], sha1(plain.copyOfRange(20, inner.at))), "wrong hash")
                    key = made; known[made.id.toHexString()] = made; if (temporary) expires[made.id.toHexString()] = agreedAt + DAY
                    salt = secret.long(0) xor mine.long(0); log += if (temporary) "V3 new temporary" else "V3 new permanent"
                    pack(0x3bcbf734, nonce, mine, sha1(secret, byteArrayOf(1), sha1(made.bytes)[0..7])[4..19])
                }
                else -> throw Broken("what?")
            }
            send(pack(0L, (now() / 1000 shl 32) or 1, back.size, back))
        }

        fun say(body: ByteArray, content: Boolean = false) {
            last = maxOf(last + 4, now() / 1000 shl 32 or 1); val seq = said * 2 + if (content) { said++; 1 } else 0
            send(key!!.seal(Record(salt, session, last, seq, body), dice(filling(body.size)), byServer = true))
        }

        private fun hear(packet: ByteArray) {
            val id = packet[0..7].toHexString(); val key = known[id]
            if (sessionOver) { socket!!.close(4401, "session_revoked_confirmed"); return }
            // One that knew it a moment ago is a line that is being closed, with its last receipts.
            if (key == null || (expires[id] ?: Int.MAX_VALUE) <= now() / 1000) { if (this.key == null) log += "V3 unknown key"; socket!!.close(4401, "authorization_unavailable"); return }
            this.key = key; val record = key.open(packet, byServer = false); val new = session == 0L; session = record.session
            val seconds = record.id ushr 32; val here = now() / 1000
            if (seconds !in here - 300..here + 30) { log += "V3 wrong time"; say(pack(Talk.BAD_MESSAGE, record.id, record.seq, if (seconds < here) 16 else 17)); return }
            if (record.salt != salt) { log += "V3 wrong salt"; say(pack(Talk.BAD_SALT, record.id, record.seq, 48, salt)); return }
            if (new) say(pack(Talk.NEW_SESSION, record.id, 1L, salt), true)
            if (record.body.int(0) == Talk.CONTAINER) { val each = Reader(record.body, 8); repeat(record.body.int(4)) { val one = each.long(); each.int(); handle(id, one, each.raw(each.int())) } } else handle(id, record.id, record.body)
        }

        private fun handle(key: String, id: Long, body: ByteArray) {
            if (body.int(0) != Talk.RECEIPT && isCut()) return
            fun answer(result: ByteArray) = say(pack(Talk.RESULT, id, result), true)
            fun answer(response: RealtimeV3Response) = answer(pack(Talk.APP_RESULT, sized(response.encode())))
            when (body.int(0)) {
                Talk.RECEIPT -> {}
                Talk.PING -> { log += "V3 ping"; say(pack(Talk.PONG, id, body.long(4))) }
                Talk.BIND -> {
                    val by = Reader(body, 4).run { val by = raw(8).toHexString(); val nonce = long(); val until = int(); val proof = sized(); by to checkProof(proof, known[by], key, id, nonce, until) }
                    if (by.first !in bound || !by.second) { log += "V3 no binding"; socket!!.close(4401, "authorization_unavailable") } else { vouched[key] = by.first; log += "V3 bound"; answer(pack(Talk.TRUE)) }
                }
                Talk.INVOKE -> {
                    val request = RealtimeV3Request.ADAPTER.decode(Reader(body, 8).sized())
                    request.auth_upgrade_session?.let {
                        log += "V3 upgrade ${it.bearer_token}"; declines?.let { why -> return answer(RealtimeV3Response(auth_upgrade_session = AuthUpgradeSessionResult(declined = AuthUpgradeDeclined(reason = why)))) }
                        bound += key; return answer(RealtimeV3Response(auth_upgrade_session = AuthUpgradeSessionResult(authorized = AuthAuthorized(user = User(id = 7), account_session_id = 70))))
                    }
                    if (vouched[key] !in bound) { socket!!.close(4401, "authorization_unavailable"); return }
                    if (request.connection_init != null) { log += "V3 open${request.connection_init!!.token}"; answer(RealtimeV3Response(connection_open = open())) }
                    request.rpc?.let { answer(RealtimeV3Response(rpc_result = RpcResult(getMe = GetMeResult(user = User(id = 7))))) }
                }
                else -> log += "V3 what?"
            }
        }

        private fun checkProof(proof: ByteArray, permanent: AuthKey?, temporary: String, message: Long, nonce: Long, until: Int): Boolean {
            if (permanent == null) return false
            // The same proof from the same numbers. The random part of it is read back from the proof itself.
            val k = permanent.bytes; val mark = proof[8..23]; val a = sha1(mark, k[0..31]); val b = sha1(k[32..47], mark, k[48..63]); val c = sha1(k[64..95], mark); val d = sha1(mark, k[96..127])
            val plain = igeDecrypt(proof.copyOfRange(24, proof.size), a[0..7] + b[8..19] + c[4..15], a[8..19] + b[0..7] + c[16..19] + d[0..7])
            val drawn = ArrayDeque(listOf(plain[0..15], plain[72..79]))
            return proof.toHexString() == permanent.vouchFor(known.getValue(temporary), session, message, nonce, until) { drawn.removeFirst() }.toHexString() && until == expires[temporary]
        }
    }

    companion object {
        private val pair = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        private val PRIVATE = pair.private as RSAPrivateKey
        val SERVER = (pair.public as RSAPublicKey).let { ServerKey(it.modulus.bytes(256), byteArrayOf(1, 0, 1)) }
    }
}
