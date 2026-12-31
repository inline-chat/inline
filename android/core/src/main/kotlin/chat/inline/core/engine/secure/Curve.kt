package chat.inline.core.engine.secure

/**
 * X25519 (RFC 7748): two sides that know each other's public number come to the same secret one. Phones have it only since
 * Android 13. Numbers are 16 parts of 16 bits, and what is done with them never depends on what the secret is.
 */
internal object Curve {
    private val BASE = ByteArray(32).also { it[0] = 9 }
    private val A24 = LongArray(16).also { it[0] = 0xDB41; it[1] = 1 }

    /** What the others may know of a [secret] of 32 random bytes. */
    fun public(secret: ByteArray): ByteArray = times(secret, BASE)

    /** Null when the other side's number is one of the few that give the same for everyone. */
    fun shared(secret: ByteArray, theirs: ByteArray): ByteArray? = times(secret, theirs).takeIf { all -> all.fold(0) { sum, one -> sum or one.toInt() } != 0 }

    fun times(secret: ByteArray, point: ByteArray): ByteArray {
        require(secret.size == 32 && point.size == 32)
        val by = secret.copyOf(); by[0] = (by[0].toInt() and 248).toByte(); by[31] = (by[31].toInt() and 127 or 64).toByte()
        val x = LongArray(16) { (point[2 * it].toLong() and 255) or (point[2 * it + 1].toLong() and 255 shl 8) }; x[15] = x[15] and 0x7fff
        val a = LongArray(16).also { it[0] = 1 }; val b = x.copyOf(); val c = LongArray(16); val d = LongArray(16).also { it[0] = 1 }
        val e = LongArray(16); val f = LongArray(16)
        for (i in 254 downTo 0) {
            val bit = (by[i ushr 3].toInt() ushr (i and 7) and 1).toLong()
            swap(a, b, bit); swap(c, d, bit)
            add(e, a, c); take(a, a, c); add(c, b, d); take(b, b, d)
            mul(d, e, e); mul(f, a, a); mul(a, c, a); mul(c, b, e)
            add(e, a, c); take(a, a, c); mul(b, a, a); take(c, d, f)
            mul(a, c, A24); add(a, a, d); mul(c, c, a); mul(a, d, f); mul(d, b, x); mul(b, e, e)
            swap(a, b, bit); swap(c, d, bit)
        }
        // One divided by c: c to the power of p - 2.
        val over = c.copyOf(); for (i in 253 downTo 0) { mul(over, over, over); if (i != 2 && i != 4) mul(over, over, c) }
        mul(a, a, over); return bytes(a)
    }

    private fun add(to: LongArray, a: LongArray, b: LongArray) { for (i in 0..15) to[i] = a[i] + b[i] }
    private fun take(to: LongArray, a: LongArray, b: LongArray) { for (i in 0..15) to[i] = a[i] - b[i] }
    private fun mul(to: LongArray, a: LongArray, b: LongArray) {
        val all = LongArray(31); for (i in 0..15) for (j in 0..15) all[i + j] += a[i] * b[j]
        // 2^256 is 38 more than twice the prime.
        for (i in 0..14) all[i] += 38 * all[i + 16]
        all.copyInto(to, 0, 0, 16); carry(to); carry(to)
    }
    private fun carry(it: LongArray) { for (i in 0..15) { it[i] += 1L shl 16; val over = it[i] shr 16; if (i < 15) it[i + 1] += over - 1 else it[0] += 38 * (over - 1); it[i] -= over shl 16 } }
    /** Both ways take the same time. */
    private fun swap(a: LongArray, b: LongArray, bit: Long) { val mask = -bit; for (i in 0..15) { val t = mask and (a[i] xor b[i]); a[i] = a[i] xor t; b[i] = b[i] xor t } }

    private fun bytes(from: LongArray): ByteArray {
        val t = from.copyOf(); repeat(3) { carry(t) }; val less = LongArray(16)
        repeat(2) {
            less[0] = t[0] - 0xffed
            for (i in 1..14) { less[i] = t[i] - 0xffff - (less[i - 1] shr 16 and 1); less[i - 1] = less[i - 1] and 0xffff }
            less[15] = t[15] - 0x7fff - (less[14] shr 16 and 1); val below = less[15] shr 16 and 1; less[14] = less[14] and 0xffff
            swap(t, less, 1 - below)
        }
        return ByteArray(32) { (t[it / 2] shr 8 * (it and 1)).toByte() }
    }
}
