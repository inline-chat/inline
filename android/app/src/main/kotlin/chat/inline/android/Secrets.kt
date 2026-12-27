package chat.inline.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import chat.inline.core.Session
import chat.inline.core.engine.secure.Keys
import chat.inline.core.engine.secure.SecureKeys
import kotlinx.coroutines.CancellationException
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Keeps tokens and keys encrypted with a key that never leaves the phone's Keystore. */
class Secrets(context: Context) {
    private val kept = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(NAME, null) as SecretKey?)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(NAME, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
    }

    /** [name] in the open, and the [secret], which opens under this name only. Throws a GeneralSecurityException when the phone can't. */
    private fun seal(name: String, secret: ByteArray): String = try {
        val cipher = Cipher.getInstance(HOW).apply { init(Cipher.ENCRYPT_MODE, key()); updateAAD(name.toByteArray()) }
        "$name:" + Base64.encodeToString(cipher.iv + cipher.doFinal(secret), Base64.NO_WRAP)
    } catch (e: ProviderException) { throw GeneralSecurityException(e) }

    /** Null when the key is gone, as after some system updates, or doesn't answer right now. */
    private fun unseal(sealed: String): ByteArray? = try {
        val bytes = Base64.decode(sealed.substringAfter(":"), Base64.NO_WRAP)
        val cipher = Cipher.getInstance(HOW).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12)); updateAAD(sealed.substringBefore(":").toByteArray()) }
        cipher.doFinal(bytes, 12, bytes.size - 12)
    } catch (_: GeneralSecurityException) { null } catch (_: ProviderException) { null } catch (_: IllegalArgumentException) { null }

    private fun open(sealed: String): Session? = unseal(sealed)?.let { Session(sealed.substringBefore(":").toLong(), String(it), kept.getBoolean("named", true)) }

    /** Throws when the phone can't keep it. */
    @Synchronized fun keep(session: Session) {
        val sealed = seal("${session.user}", session.token.toByteArray())
        if (!kept.edit().putString("now", sealed).putBoolean("named", session.named).remove("keys").commit()) throw IOException("not written")
    }

    /** Null also when one is kept that can't be read: then signing in again is the way back. */
    fun session(): Session? = kept.getString("now", null)?.let(::open)
    val isEmpty get() = !kept.contains("now")

    /** [toEnd]: the server still has to hear that it is over. */
    @Synchronized fun forget(toEnd: Boolean) = kept.edit(commit = true) {
        val now = kept.getString("now", null)
        remove("now"); remove("named"); remove("keys")
        if (toEnd && now != null) putStringSet("ending", ending() + now)
    }

    /** The keys of the session that is kept now. Once that one is forgotten nothing of it is written any more, however late it comes. */
    fun keys(): Keys = object : Keys {
        private val owner = kept.getString("now", null)
        private val isOver get() = owner == null || kept.getString("now", null) != owner

        override suspend fun load(): SecureKeys? = kept.getString("keys", null)?.takeIf { !isOver }?.let(::unseal)?.let(SecureKeys::from)
        override suspend fun keep(new: SecureKeys) {
            val sealed = try { seal("keys-${new.user}", new.bytes()) } catch (e: GeneralSecurityException) { throw IOException("not sealed", e) }
            synchronized(this@Secrets) {
                if (isOver) throw CancellationException("signed out")
                if (!kept.edit().putString("keys", sealed).commit()) throw IOException("not written")
            }
        }
    }

    private fun ending(): Set<String> = kept.getStringSet("ending", null).orEmpty()

    /** Sessions the server doesn't know the end of yet. [end] says whether it does now. */
    suspend fun ended(end: suspend (Session) -> Boolean) {
        for (sealed in ending()) if (end(open(sealed) ?: continue)) synchronized(this) { kept.edit(commit = true) { putStringSet("ending", ending() - sealed) } }
    }

    private companion object { const val NAME = "session"; const val HOW = "AES/GCM/NoPadding" }
}
