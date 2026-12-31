package chat.inline.core

import chat.inline.core.engine.secure.Curve
import chat.inline.core.engine.secure.dice
import chat.inline.core.engine.secure.sha256
import java.security.GeneralSecurityException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * What the server tells this phone while the app isn't connected. It comes by way of Google, who can't read it. The words are
 * the server's, in English, as the app's own are for now.
 */
sealed interface Push {
    /** Someone wrote. [title] is the name of a thread, and nothing where two people talk. */
    class Said(val chat: Long, val message: Long, val from: Long, val name: String, val face: String?, val title: String?, val emoji: String?, val text: String, val silent: Boolean, val urgent: Boolean, /** What was read or deleted elsewhere before, as far as this phone may not have heard of it. */ val before: List<Push>) : Push
    /** Something else that the person should know, such as that an agent waits for them. */
    class Told(val chat: Long?, val title: String, val text: String, val silent: Boolean) : Push
    class Read(val chat: Long, val upTo: Long) : Push
    class Deleted(val chat: Long, val messages: List<Long>) : Push
}

/** Opens what is encrypted for this phone and this account. Never log it. */
class PushKey private constructor(private val secret: ByteArray) {
    val public = Curve.public(secret)
    /** Says which key something was encrypted for, as on the iPhone. */
    val name = "x25519:" + sha256(public).take(8).joinToString("") { "%02x".format(it) }
    /** To be sealed and written down. */
    fun bytes(): ByteArray = secret.copyOf()
    override fun toString() = "PushKey($name)"

    /** [sealed] is the JSON that came. Null when it isn't for this key, or is something that this version doesn't know. */
    fun open(sealed: String): Push? = try {
        val all = readJson(sealed) as? Map<*, *> ?: return null
        fun part(name: String, size: Int? = null) = (all[name] as? String)?.let { Base64.getUrlDecoder().decode(it) }?.takeIf { size == null || it.size == size }
        if (all["version"] != 1L || all["algorithm"] != HOW || all["keyId"].let { it != null && it != name }) return null
        val theirs = part("ephemeralPublicKey", 32) ?: return null; val salt = part("salt", 16) ?: return null; val iv = part("iv", 12) ?: return null; val text = part("ciphertext") ?: return null; val tag = part("tag", 16) ?: return null
        val shared = Curve.shared(secret, theirs) ?: return null
        val key = hmac(hmac(salt, shared), INFO + 1.toByte())
        val plain = Cipher.getInstance("AES/GCM/NoPadding").run { init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv)); doFinal(text + tag) }
        read(readJson(plain.decodeToString()) as? Map<*, *> ?: return null)
    } catch (_: NotJson) { null } catch (_: IllegalArgumentException) { null } catch (_: GeneralSecurityException) { null }

    private fun read(it: Map<*, *>): Push? {
        val chat = chat(it["threadId"])
        return when (it["kind"]) {
            "send_message" -> {
                val from = it["sender"] as? Map<*, *> ?: return null; val name = (from["displayName"] as? String)?.trim().orEmpty(); val thread = it["isThread"] == true; val said = (it["body"] as? String).orEmpty(); val title = (it["title"] as? String)?.trim()?.ifEmpty { null }
                // In a thread that has a title the name stands before the words. The notification has a place of its own for it. One without a title is named after whoever wrote.
                val named = thread && title != null && (name.isEmpty() || title != name || said.startsWith("$name: "))
                Push.Said(
                    chat ?: return null, number(it["messageId"]) ?: return null, number(from["id"]) ?: 0, name, (from["profilePhotoUrl"] as? String)?.takeIf { url -> url.startsWith("https://") },
                    title?.takeIf { named }, (it["threadEmoji"] as? String)?.ifBlank { null }, if (named && name.isNotEmpty()) said.removePrefix("$name: ") else said, it["silent"] == true, it["urgent"] == true, before(it["sync"] as? Map<*, *>),
                )
            }
            "alert" -> Push.Told(chat, (it["title"] as? String).orEmpty(), (it["body"] as? String).orEmpty(), it["silent"] == true)
            "messages_read" -> Push.Read(chat ?: return null, number(it["readUpToMessageId"]) ?: return null)
            "message_deleted" -> Push.Deleted(chat ?: return null, numbers(it["messageIds"]))
            else -> null
        }
    }

    private fun before(sync: Map<*, *>?): List<Push> {
        fun each(name: String, make: (Long, Map<*, *>) -> Push?) = (sync?.get(name) as? List<*>).orEmpty().mapNotNull { one -> (one as? Map<*, *>)?.let { chat(it["threadId"])?.let { chat -> make(chat, it) } } }
        return each("read") { chat, one -> number(one["upTo"])?.let { Push.Read(chat, it) } } + each("deleted") { chat, one -> Push.Deleted(chat, numbers(one["ids"])) }
    }
    private fun chat(it: Any?) = (it as? String)?.removePrefix("chat_")?.toLongOrNull()
    /** Numbers of messages come as text: some readers of JSON can't have such large ones. */
    private fun number(it: Any?) = it as? Long ?: (it as? String)?.toLongOrNull()
    private fun numbers(it: Any?) = (it as? List<*>).orEmpty().mapNotNull(::number)

    companion object {
        /** What the server has to know of the form. From 2 on it encrypts everything. */
        internal const val FORM = 2
        private const val HOW = "X25519_HKDF_SHA256_AES256_GCM"
        private val INFO = "inline.push-content.v1".toByteArray()
        fun new() = PushKey(dice(32))
        fun from(bytes: ByteArray): PushKey? = if (bytes.size == 32) PushKey(bytes.copyOf()) else null
        private fun hmac(key: ByteArray, text: ByteArray): ByteArray = Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(text) }
    }
}
