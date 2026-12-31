package chat.inline.core.engine.secure

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.zip.GZIPInputStream
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/** The other side sent something that this protocol doesn't allow. [what] is always our own words, never what was sent. */
internal class Broken(what: String) : IOException(what)
internal fun need(fits: Boolean, what: String) { if (!fits) throw Broken(what) }

/** So many random bytes. The tests put known ones in its place. */
internal typealias Dice = (Int) -> ByteArray
internal val dice: Dice = SecureRandom().let { source -> { size -> ByteArray(size).also(source::nextBytes) } }
internal fun Dice.long() = this(8).long(0)

internal const val LARGEST = 16 * 1024 * 1024

// ---- numbers and texts, little end first

/** Int, Long and ByteArray, one after the other. */
internal fun pack(vararg parts: Any): ByteArray {
    val into = ByteBuffer.allocate(parts.sumOf { when (it) { is Int -> 4; is Long -> 8; else -> (it as ByteArray).size } }).order(ByteOrder.LITTLE_ENDIAN)
    for (part in parts) when (part) { is Int -> into.putInt(part); is Long -> into.putLong(part); else -> into.put(part as ByteArray) }
    return into.array()
}

/** Bytes with their length in front, filled up to four. */
internal fun sized(bytes: ByteArray): ByteArray {
    require(bytes.size <= 0xffffff)
    val head = if (bytes.size < 254) byteArrayOf(bytes.size.toByte()) else pack(254 or (bytes.size shl 8))
    return pack(head, bytes, ByteArray(-(head.size + bytes.size) and 3))
}

internal fun ByteArray.int(at: Int) = ByteBuffer.wrap(this).order(ByteOrder.LITTLE_ENDIAN).getInt(at)
internal fun ByteArray.long(at: Int) = ByteBuffer.wrap(this).order(ByteOrder.LITTLE_ENDIAN).getLong(at)

/** Reads what [pack] and [sized] write, and stops at anything that doesn't fit. */
internal class Reader(private val from: ByteArray, at: Int = 0) {
    var at = at; private set
    private fun take(size: Int): Int { need(size >= 0 && size <= from.size - at, "too short"); return at.also { at += size } }
    fun int() = from.int(take(4))
    fun long() = from.long(take(8))
    fun raw(size: Int) = take(size).let { from.copyOfRange(it, it + size) }
    fun sized(): ByteArray {
        val first = from[take(1)].toInt() and 255; need(first != 255, "bad length")
        val size = if (first < 254) first else { take(3); need(at >= 4, "too short"); from.int(at - 4) ushr 8 }
        val bytes = raw(size)
        repeat(-(size + if (first < 254) 1 else 4) and 3) { need(from[take(1)] == 0.toByte(), "bad filling") }
        return bytes
    }
    fun end() = need(at == from.size, "too long")
}

/** As a whole number, big end first. */
internal val ByteArray.number get() = BigInteger(1, this)
internal fun BigInteger.bytes(size: Int): ByteArray { val all = toByteArray(); return ByteArray(size).also { val n = minOf(size, all.size); all.copyInto(it, size - n, all.size - n) } }

/** Without packing, if it is packed. */
internal fun unpacked(body: ByteArray): ByteArray {
    if (body.size < 4 || body.int(0) != GZIP) return body
    val packed = Reader(body, 4).run { sized().also { end() } }; val out = ByteArrayOutputStream()
    // Something small can unpack to something endless.
    GZIPInputStream(packed.inputStream()).use { val part = ByteArray(8192); while (true) { val n = it.read(part); if (n < 0) break; out.write(part, 0, n); need(out.size() <= LARGEST, "too large") } }
    return out.toByteArray().also { need(it.size >= 4 && it.size % 4 == 0, "bad size") }
}
internal const val GZIP = 0x3072cfa1

// ---- hashes and AES

internal fun sha1(vararg parts: ByteArray): ByteArray = MessageDigest.getInstance("SHA-1").run { parts.forEach(::update); digest() }
internal fun sha256(vararg parts: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").run { parts.forEach(::update); digest() }

/** Takes as long when they differ early as when they differ late. */
internal fun same(a: ByteArray, b: ByteArray) = MessageDigest.isEqual(a, b)
internal infix fun ByteArray.xor(other: ByteArray) = ByteArray(size) { (this[it].toInt() xor other[it].toInt()).toByte() }
internal operator fun ByteArray.get(range: IntRange) = copyOfRange(range.first, range.last + 1)

internal fun aes(how: String, mode: Int, key: ByteArray, iv: ByteArray? = null): Cipher =
    Cipher.getInstance("AES/$how/NoPadding").apply { init(mode, SecretKeySpec(key, "AES"), iv?.let(::IvParameterSpec)) }

/**
 * AES-IGE, where each block is mixed with the one before it, both plain and encrypted: c = E(p ^ c before) ^ p before.
 * No phone has it. With x = c ^ p before, x = E(p ^ p before that ^ x before), and that is CBC, so all of it is one call.
 */
internal fun igeEncrypt(plain: ByteArray, key: ByteArray, iv: ByteArray): ByteArray {
    require(plain.size % 16 == 0 && iv.size == 32)
    val mixed = plain.copyOf(); for (i in 32 until plain.size) mixed[i] = (plain[i].toInt() xor plain[i - 32].toInt()).toByte()
    for (i in 16 until minOf(32, plain.size)) mixed[i] = (plain[i].toInt() xor iv[i].toInt()).toByte()
    val out = aes("CBC", Cipher.ENCRYPT_MODE, key, iv[0..15]).doFinal(mixed)
    for (i in out.indices) out[i] = (out[i].toInt() xor (if (i < 16) iv[i + 16] else plain[i - 16]).toInt()).toByte()
    return out
}

/** The way back needs each plain block before it can start on the next one, so here every block is a call of its own. */
internal fun igeDecrypt(sealed: ByteArray, key: ByteArray, iv: ByteArray): ByteArray {
    need(sealed.size % 16 == 0 && iv.size == 32, "bad size")
    val cipher = aes("ECB", Cipher.DECRYPT_MODE, key); val out = ByteArray(sealed.size); val block = ByteArray(16)
    for (at in sealed.indices step 16) {
        for (i in 0..15) block[i] = (sealed[at + i].toInt() xor (if (at == 0) iv[16 + i] else out[at - 16 + i]).toInt()).toByte()
        cipher.update(block, 0, 16, out, at)
        for (i in 0..15) out[at + i] = (out[at + i].toInt() xor (if (at == 0) iv[i] else sealed[at - 16 + i]).toInt()).toByte()
    }
    return out
}
