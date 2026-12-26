package chat.inline.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import androidx.core.content.edit
import chat.inline.core.Session
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Keeps tokens encrypted with a key that never leaves the phone's Keystore. */
class Secrets(context: Context) {
    private val kept = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(NAME, null) as SecretKey?)?.let { return it }
        val spec = KeyGenParameterSpec.Builder(NAME, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
    }

    /** The user in the open, and the token, which opens for this user only. */
    private fun seal(session: Session): String {
        val cipher = Cipher.getInstance(HOW).apply { init(Cipher.ENCRYPT_MODE, key()); updateAAD("${session.user}".toByteArray()) }
        return "${session.user}:" + Base64.encodeToString(cipher.iv + cipher.doFinal(session.token.toByteArray()), Base64.NO_WRAP)
    }

    /** Null when the key is gone, as after some system updates, or doesn't answer right now. */
    private fun unseal(sealed: String): Session? = try {
        val user = sealed.substringBefore(":"); val bytes = Base64.decode(sealed.substringAfter(":"), Base64.NO_WRAP)
        val cipher = Cipher.getInstance(HOW).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, 12)); updateAAD(user.toByteArray()) }
        Session(user.toLong(), String(cipher.doFinal(bytes, 12, bytes.size - 12)), kept.getBoolean("named", true))
    } catch (_: GeneralSecurityException) { null } catch (_: ProviderException) { null } catch (_: IllegalArgumentException) { null }

    /** Throws when the phone can't keep it. */
    @Synchronized fun keep(session: Session) {
        val sealed = try { seal(session) } catch (e: ProviderException) { throw GeneralSecurityException(e) }
        if (!kept.edit().putString("now", sealed).putBoolean("named", session.named).commit()) throw IOException("not written")
    }

    /** Null also when one is kept that can't be read: then signing in again is the way back. */
    fun session(): Session? = kept.getString("now", null)?.let(::unseal)
    val isEmpty get() = !kept.contains("now")

    /** [toEnd]: the server still has to hear that it is over. */
    @Synchronized fun forget(toEnd: Boolean) = kept.edit(commit = true) {
        val now = kept.getString("now", null)
        remove("now"); remove("named")
        if (toEnd && now != null) putStringSet("ending", ending() + now)
    }

    private fun ending(): Set<String> = kept.getStringSet("ending", null).orEmpty()

    /** Sessions the server doesn't know the end of yet. [end] says whether it does now. */
    suspend fun ended(end: suspend (Session) -> Boolean) {
        for (sealed in ending()) if (end(unseal(sealed) ?: continue)) synchronized(this) { kept.edit(commit = true) { putStringSet("ending", ending() - sealed) } }
    }

    private companion object { const val NAME = "session"; const val HOW = "AES/GCM/NoPadding" }
}
