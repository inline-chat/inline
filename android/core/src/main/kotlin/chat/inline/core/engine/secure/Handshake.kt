package chat.inline.core.engine.secure

import java.math.BigInteger

/** A public key the server proves itself with. */
internal class ServerKey(val modulus: ByteArray, val exponent: ByteArray) {
    val fingerprint = sha1(sized(modulus), sized(exponent)).long(12)
}

/** What a handshake gives. [expires] in the server's seconds, for a temporary key. */
internal class Agreed(val key: AuthKey, val salt: Long, val serverTime: Int, val expires: Int?)

/** How long a temporary key lives. The server takes no other number. */
internal const val DAY = 86_400

/**
 * Makes a new key together with the server, which has to be one that holds a key of the [ring]. Nobody who listens learns the
 * key, also not someone who gets the server's own keys later. [ask] sends a packet and waits for the answer.
 */
internal suspend fun agree(ring: List<ServerKey>, temporary: Boolean, dice: Dice, ask: suspend (ByteArray) -> ByteArray): Agreed {
    val nonce = dice(16)
    val offer = Reader(ask(pack(0xbe7e8ef1.toInt(), nonce)))
    need(offer.int() == 0x05162463 && same(offer.raw(16), nonce), "another handshake")
    val serverNonce = offer.raw(16); val pq = offer.sized()
    need(offer.int() == 0x1cb5c415, "no list"); val count = offer.int(); need(count in 0..64, "too many keys")
    val offered = List(count) { offer.long() }; offer.end()
    val server = ring.firstOrNull { it.fingerprint in offered } ?: throw Broken("no server of ours")

    // Splitting a number costs whoever asks a little work each time.
    val (p, q) = split(pq, dice); val secret = dice(32)
    val kind = if (temporary) 0x56fddf88 else 0xa9f55f95.toInt()
    val inner = pack(kind, sized(pq), sized(p), sized(q), nonce, serverNonce, secret, 1) + if (temporary) pack(DAY) else ByteArray(0)
    val answer = Reader(ask(pack(0xd712e4be.toInt(), nonce, serverNonce, sized(p), sized(q), server.fingerprint, sized(server.encrypt(inner, dice)))))
    val said = answer.int()
    need(same(answer.raw(16), nonce) and same(answer.raw(16), serverNonce), "another handshake")
    if (said == 0x79cb045d) { need(same(answer.raw(16), sha1(secret)[4..19]), "not from the server"); answer.end(); throw Broken("the server says no") }
    need(said == 0xd0e8075c.toInt(), "no answer to this")
    val sealed = answer.sized(); answer.end()

    val (key, iv) = between(secret, serverNonce)
    need(sealed.size >= 32, "too short")
    val plain = igeDecrypt(sealed, key, iv); val numbers = Reader(plain, 20)
    val right = numbers.int() == 0xb5890dba.toInt()
    val innerNonces = numbers.raw(32); val g = numbers.int(); val prime = numbers.sized(); val theirs = numbers.sized(); val serverTime = numbers.int()
    need(plain.size - numbers.at in 0..15 && same(plain[0..19], sha1(plain.copyOfRange(20, numbers.at))), "not from the server")
    need(right && same(innerNonces, nonce + serverNonce), "another handshake")
    needGood(prime, g); needGood(theirs, prime)

    var before = 0L
    repeat(5) {
        val exponent = dice(256).number; val ours = g.toBigInteger().modPow(exponent, prime.number).bytes(256)
        needGood(ours, prime)
        val made = AuthKey(theirs.number.modPow(exponent, prime.number).bytes(256)); val hash = sha1(made.bytes)[0..7]
        val mine = pack(0x6643b654, nonce, serverNonce, before, sized(ours))
        val result = Reader(ask(pack(0xf5045f1f.toInt(), nonce, serverNonce, sized(igeEncrypt(sha1(mine) + mine + dice(-(20 + mine.size) and 15), key, iv)))))
        val outcome = when (result.int()) { 0x3bcbf734 -> 1; 0x46dc1fb9 -> 2; 0xa69dae02.toInt() -> 3; else -> throw Broken("no answer to this") }
        need(same(result.raw(16), nonce) and same(result.raw(16), serverNonce), "another handshake")
        // Only the real server knows the secret, so here it has shown who it is.
        need(same(result.raw(16), sha1(secret, byteArrayOf(outcome.toByte()), hash)[4..19]), "not from the server"); result.end()
        if (outcome == 1) return Agreed(made, secret.long(0) xor serverNonce.long(0), serverTime, if (temporary) serverTime + DAY else null)
        need(outcome == 2, "the server says no")
        // It has a key with this number already. Once more, with another exponent.
        before = hash.long(0)
    }
    throw Broken("the server says no")
}

/** What the rest of a handshake is encrypted with. */
internal fun between(secret: ByteArray, serverNonce: ByteArray): Pair<ByteArray, ByteArray> {
    val a = sha1(secret, serverNonce); val b = sha1(serverNonce, secret)
    return a + b[0..11] to b[12..19] + sha1(secret, secret) + secret[0..3]
}

/** RSA, for data of up to 144 bytes, mixed so that changing any bit of it changes all of it. */
internal fun ServerKey.encrypt(data: ByteArray, dice: Dice): ByteArray {
    require(data.size <= 144)
    repeat(64) {
        val filled = data + dice(192 - data.size); val key = dice(32)
        val sealed = igeEncrypt(filled.reversedArray() + sha256(key, filled), key, ByteArray(32))
        val block = ((key xor sha256(sealed)) + sealed).number
        if (block < modulus.number) return block.modPow(exponent.number, modulus.number).bytes(256)
    }
    throw Broken("no luck with RSA")
}

// ---- is it safe to use these numbers?

/** The prime everyone uses, Telegram's. Another one is allowed, and takes long to check. */
internal val PRIME = BigInteger(
    "c71caeb9c6b1c9048e6c522f70f13f73980d40238e3e21c14934d037563d930f48198a0aa7c14058229493d22530f4dbfa336f6e0ac925139543aed44cce7c37" +
        "20fd51f69458705ac68cd4fe6b6b13abdc9746512969328454f18faf8c595f642477fe96bb2a941d5bcd1d4ac8cc49880708fa9b378e3c4f3a9060bee67cf9a4" +
        "a4a695811051907e162753b56b0f6b410dba74d8a84b2a14b3144e0ef1284754fd17ed950d5965b4b9dd46582db1178d169c6bc465b0d6ff9ca3928fef5b9ae4" +
        "e418fc15e83ebea0f87fa9ff5eed70050ded2849f47bf959d956850ce929851f0d8115f635b105ee2e4e15d04b2454bf6f4fadf034b10403119cd8e3b92fcc5b", 16,
)
@Volatile private var known = PRIME
private val MARGIN = BigInteger.ONE.shiftLeft(2048 - 64)

private fun needGood(prime: ByteArray, g: Int) {
    val p = prime.number; fun rest(by: Int) = p.mod(by.toBigInteger()).toInt()
    // So that the generator reaches as many numbers as it can without giving a bit of the exponent away.
    val fits = when (g) { 2 -> rest(8) == 7; 3 -> rest(3) == 2; 4 -> true; 5 -> rest(5) in setOf(1, 4); 6 -> rest(24) in setOf(19, 23); 7 -> rest(7) in setOf(3, 5, 6); else -> false }
    need(prime.size == 256 && p.bitLength() == 2048 && fits, "unsafe numbers")
    if (p == known) return
    need(isPrime(p) && isPrime(p.shiftRight(1)), "unsafe numbers"); known = p
}

/** One that is very small or very large would give the key away. */
private fun needGood(value: ByteArray, prime: ByteArray) = need(value.size <= 256 && value.number >= MARGIN && value.number <= prime.number - MARGIN, "unsafe numbers")

/** Miller-Rabin with 64 random bases. Java's own takes fewer, which is enough for numbers nobody chose to fool us. */
internal fun isPrime(n: BigInteger, dice: Dice = chat.inline.core.engine.secure.dice): Boolean {
    val one = BigInteger.ONE; val less = n - one; val twos = less.lowestSetBit; val odd = less.shiftRight(twos)
    if (n < 5.toBigInteger() || twos == 0) return false
    return (1..64).all {
        val base = dice(n.bitLength() / 8 + 8).number.mod(n - 3.toBigInteger()) + BigInteger.TWO
        var x = base.modPow(odd, n)
        x == one || x == less || (1 until twos).any { x = x * x % n; x == less }
    }
}

// ---- splitting a number into its two primes

/** The smaller one first. Nobody has vouched for the number yet, so it may cost us only so much: a real one takes 2^15 steps, and we go up to 2^19. */
internal fun split(pq: ByteArray, dice: Dice): Pair<ByteArray, ByteArray> {
    need(pq.size in 1..8, "bad riddle"); val n = pq.number.toLong(); need(n > 3, "bad riddle")
    val p = if (n and 1 == 0L) 2 else Rho(n).find(dice); val q = n / p
    fun small(value: Long) = value.toBigInteger().let { it.bytes((it.bitLength() + 7) / 8) }
    return small(minOf(p, q)) to small(maxOf(p, q))
}

/** Pollard's rho for an odd [n] below 2^63, with Montgomery's multiplication: Long only, where BigInteger takes twenty times as long. */
private class Rho(private val n: Long) {
    /** n * inverse = 1 in 64 bits: each round doubles how many of them are right. */
    private val inverse = run { var x = n; repeat(5) { x *= 2 - n * x }; x }
    private fun times(a: Long, b: Long): Long { val t = high(a, b) - high(a * b * inverse, n); return if (t < 0) t + n else t }
    private fun high(a: Long, b: Long): Long {
        val a1 = a ushr 32; val a0 = a and LOW; val b1 = b ushr 32; val b0 = b and LOW
        val t = a1 * b0 + (a0 * b0 ushr 32); val u = (t and LOW) + a0 * b1
        return a1 * b1 + (t ushr 32) + (u ushr 32)
    }
    private fun into(a: Long) = a.toBigInteger().shiftLeft(64).mod(n.toBigInteger()).toLong()
    private tailrec fun common(a: Long, b: Long): Long = if (b == 0L) a else common(b, a % b)

    fun find(dice: Dice): Long {
        fun pick(below: Long) = dice(8).number.mod(below.toBigInteger()).toLong()
        var left = 1 shl 19
        while (left > 0) {
            var x = into(pick(n - 2) + 2); var y = x; val c = into(pick(n - 1) + 1)
            fun next(a: Long): Long { val s = times(a, a) - (n - c); return if (s < 0) s + n else s }
            var found = 1L
            while (found == 1L && left > 0) {
                // Looking for a common divisor is the slow part, so 64 steps share one look.
                val x0 = x; val y0 = y; var all = 1L
                repeat(64) { x = next(x); y = next(next(y)); all = times(all, Math.abs(x - y)) }
                found = common(n, all); left -= 64
                if (found == n) { x = x0; y = y0; do { x = next(x); y = next(next(y)); found = common(n, Math.abs(x - y)) } while (found == 1L) }
            }
            if (found != 1L && found != n) return found
        }
        throw Broken("the riddle is too hard")
    }
    private companion object { const val LOW = 0xffffffffL }
}
