package chat.inline.core.engine.secure

import javax.crypto.Cipher

/**
 * What travels in the WebSocket: each packet with its length in front, all of it under a stream cipher whose keys are sent along.
 * That keeps nothing secret. It is there so that the traffic has no shape; what protects it is the [Record] inside.
 */
internal class Carrier(private val out: Cipher, private val back: Cipher) {
    fun wrap(packet: ByteArray): ByteArray {
        val words = packet.size / 4; require(packet.isNotEmpty() && packet.size % 4 == 0 && packet.size <= LARGEST)
        return out.update(pack(if (words < 127) byteArrayOf(words.toByte()) else pack(0x7f or (words shl 8)), packet))
    }

    /** Null for a short receipt, which we never ask for. */
    fun unwrap(frame: ByteArray): ByteArray? {
        need(frame.size in 4..LARGEST + 4, "bad frame")
        val clear = back.update(frame); val first = clear[0].toInt() and 255
        if (clear.size == 4 && first and 0x80 != 0) return null
        val head = if (first and 0x7f < 127) 1 else 4
        val words = if (head == 1) first and 0x7f else clear.int(0) ushr 8
        need(words > 0 && clear.size == head + words * 4, "bad frame")
        return clear.copyOfRange(head, clear.size)
    }

    companion object {
        /** The first 64 bytes, and the carrier that goes with them. */
        fun start(dice: Dice): Pair<ByteArray, Carrier> {
            var clear = dice(64); while (looksLikeSomethingElse(clear)) clear = dice(64)
            // Abridged frames, data centre 1.
            clear.fill(0xef.toByte(), 56, 60); clear[60] = 1; clear[61] = 0
            val back = clear.reversedArray()
            val out = aes("CTR", Cipher.ENCRYPT_MODE, clear[8..39], clear[40..55])
            return clear[0..55] + out.update(clear)[56..63] to Carrier(out, aes("CTR", Cipher.DECRYPT_MODE, back[8..39], back[40..55]))
        }

        private val TAKEN = setOf(0x44414548, 0x54534f50, 0x20544547, 0x4954504f, 0xeeeeeeee.toInt(), 0xdddddddd.toInt(), 0x02010316)
        /** Like HTTP, TLS, or another way to frame packets. */
        internal fun looksLikeSomethingElse(start: ByteArray) = start[0] == 0xef.toByte() || start.int(0) in TAKEN || start.int(4) == 0
    }
}
