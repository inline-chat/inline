package chat.inline.core.engine.secure

/** A key both sides made together. It opens everything, so nothing ever prints it. */
internal class AuthKey(val bytes: ByteArray) {
    init { require(bytes.size == 256) }
    /** Tells the server which key it is. */
    val id = sha1(bytes)[12..19]
    override fun toString() = "AuthKey"
}

/** One message as it travels, encrypted with an [AuthKey]. */
internal class Record(val salt: Long, val session: Long, val id: Long, val seq: Int, val body: ByteArray) {
    override fun toString() = "Record"
}

/** At least 12, so that two equal messages never look equal. */
internal fun filling(body: Int) = 12 + (-(32 + body + 12) and 15)

internal fun AuthKey.seal(record: Record, filling: ByteArray, byServer: Boolean = false): ByteArray {
    require(record.body.size % 4 == 0 && filling.size in 12..1024)
    val plain = pack(record.salt, record.session, record.id, record.seq, record.body.size, record.body, filling)
    require(plain.size + 24 <= LARGEST)
    val mark = mark(plain, byServer); val (key, iv) = keys(mark, byServer)
    return pack(id, mark, igeEncrypt(plain, key, iv))
}

/** Throws [Broken] unless whoever has this key wrote it, in this direction. */
internal fun AuthKey.open(packet: ByteArray, byServer: Boolean = true): Record {
    need(packet.size in 72..LARGEST && (packet.size - 24) % 16 == 0, "bad size")
    val mark = packet[8..23]; val (key, iv) = keys(mark, byServer)
    val plain = igeDecrypt(packet.copyOfRange(24, packet.size), key, iv)
    // Both are looked at before anything is said, and nothing in it is read before that.
    need(same(packet[0..7], id) and same(mark, mark(plain, byServer)), "not from the server")
    val size = plain.int(28); val left = plain.size - 32L - size
    need(size >= 0 && size % 4 == 0 && left in 12..1024, "bad length")
    val record = Record(plain.long(0), plain.long(8), plain.long(16), plain.int(24), plain.copyOfRange(32, 32 + size))
    need(if (byServer) record.id and 1 == 1L else record.id and 3 == 0L && record.id.toInt() != 0, "wrong direction")
    need(record.seq >= 0, "bad number")
    return record
}

private fun AuthKey.mark(plain: ByteArray, byServer: Boolean): ByteArray { val x = if (byServer) 8 else 0; return sha256(bytes[88 + x..119 + x], plain)[8..23] }

private fun AuthKey.keys(mark: ByteArray, byServer: Boolean): Pair<ByteArray, ByteArray> {
    val x = if (byServer) 8 else 0
    val a = sha256(mark, bytes[x..x + 35]); val b = sha256(bytes[40 + x..75 + x], mark)
    return a[0..7] + b[8..23] + a[24..31] to b[0..7] + a[8..23] + b[24..31]
}

/**
 * Proves that whoever has the [temporary] key has this one too, so the server lets the temporary one speak for it.
 * It is for one message in one session only, and written in the older way of encrypting, as MTProto wants it.
 */
internal fun AuthKey.vouchFor(temporary: AuthKey, session: Long, message: Long, nonce: Long, expires: Int, dice: Dice): ByteArray {
    val inner = pack(0x75a3f765, nonce, temporary.id, id, session, expires)
    val plain = pack(dice(16), message, 0, inner.size, inner)
    val mark = sha1(plain)[4..19]
    val a = sha1(mark, bytes[0..31]); val b = sha1(bytes[32..47], mark, bytes[48..63]); val c = sha1(bytes[64..95], mark); val d = sha1(mark, bytes[96..127])
    val key = a[0..7] + b[8..19] + c[4..15]; val iv = a[8..19] + b[0..7] + c[16..19] + d[0..7]
    return pack(id, mark, igeEncrypt(plain + dice(8), key, iv))
}
