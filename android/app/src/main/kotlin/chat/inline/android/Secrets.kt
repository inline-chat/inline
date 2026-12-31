package chat.inline.android

import android.content.Context
import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.util.Base64
import chat.inline.core.PushKey
import chat.inline.core.Session
import chat.inline.core.engine.secure.Keys
import chat.inline.core.engine.secure.SecureKeys
import kotlinx.coroutines.CancellationException
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Keeps tokens and keys encrypted with a key that never leaves the phone's Keystore. */
class Secrets(context: Context) {
    private val kept = context.getSharedPreferences("session", Context.MODE_PRIVATE)

    private fun key(): SecretKey? = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.getKey(NAME, null) as SecretKey?
    /** Only for writing: a new one opens nothing that is there. */
    private fun newKey(): SecretKey {
        val spec = KeyGenParameterSpec.Builder(NAME, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build()
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply { init(spec) }.generateKey()
    }

    /** [name] in the open, and the [secret], which opens under this name only. Throws a GeneralSecurityException when the phone can't. */
    private fun seal(name: String, secret: ByteArray): String = try {
        val cipher = Cipher.getInstance(HOW).apply { init(Cipher.ENCRYPT_MODE, key() ?: newKey()); updateAAD(name.toByteArray()) }
        "$name:" + Base64.encodeToString(cipher.iv + cipher.doFinal(secret), Base64.NO_WRAP)
    } catch (e: ProviderException) { throw GeneralSecurityException(e) }

    /** Null when nothing opens it ever again: the key is gone, as after some system updates, or is another one. Throws an IOException when the Keystore doesn't answer right now. */
    private fun unseal(sealed: String): ByteArray? = try {
        val key = key(); val bytes = Base64.decode(sealed.substringAfter(":"), Base64.NO_WRAP)
        if (key == null || bytes.size < 28) null else Cipher.getInstance(HOW).run { init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes, 0, 12)); updateAAD(sealed.substringBefore(":").toByteArray()); doFinal(bytes, 12, bytes.size - 12) }
    } catch (_: AEADBadTagException) { null } catch (_: KeyPermanentlyInvalidatedException) { null } catch (_: IllegalArgumentException) { null
    } catch (trouble: GeneralSecurityException) { throw IOException("the Keystore doesn't answer", trouble) } catch (trouble: ProviderException) { throw IOException("the Keystore doesn't answer", trouble) }

    /** On disk when it returns. Otherwise it throws, and everything is as before: nobody goes by what is gone after the next start. */
    private fun write(change: SharedPreferences.Editor.() -> Unit) {
        val before = kept.all
        if (kept.edit().also(change).commit()) return
        kept.edit(now = true) {
            clear()
            for ((name, value) in before) when (value) { is String -> putString(name, value); is Boolean -> putBoolean(name, value); is Set<*> -> putStringSet(name, value.map { "$it" }.toSet()) }
        }
        throw IOException("not written")
    }

    /** As [unseal]. */
    private fun open(sealed: String): Session? = unseal(sealed)?.let { Session(sealed.substringBefore(":").toLong(), String(it), kept.getBoolean("named", true)) }

    /** Throws when the phone can't keep it. */
    @Synchronized fun keep(session: Session) {
        val sealed = seal("${session.user}", session.token.toByteArray())
        write { putString("now", sealed); putBoolean("named", session.named); remove("keys"); remove("push") }
    }

    /** Null also when one is kept that nothing opens any more: then signing in again is the way back. Throws an IOException when the phone can't tell right now, which doesn't mean that nobody is signed in. */
    fun session(): Session? = kept.getString("now", null)?.let(::open)
    val isEmpty get() = !kept.contains("now")

    /** [toEnd]: the server still has to hear that it is over. For this start of the app it is forgotten also when the disk is full, and the server ends it. */
    @Synchronized fun forget(toEnd: Boolean) = kept.edit(now = true) {
        val now = kept.getString("now", null)
        remove("now"); remove("named"); remove("keys"); remove("push")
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
                write { putString("keys", sealed) }
            }
        }
    }

    /**
     * Whose session it is, and the key that pushes for it are encrypted for. A push can start the app, so it is there without
     * the account. [make]: a new one if there is none that opens. Null: nobody is signed in, or there is none.
     */
    @Synchronized fun push(make: Boolean = false): Pair<Long, PushKey>? {
        val user = kept.getString("now", null)?.substringBefore(":")?.toLongOrNull() ?: return null; val sealed = kept.getString("push", null)
        sealed?.takeIf { it.startsWith("push-$user:") }?.let(::unseal)?.let(PushKey::from)?.let { return user to it }
        if (!make) return null
        val new = PushKey.new(); val closed = try { seal("push-$user", new.bytes()) } catch (e: GeneralSecurityException) { throw IOException("not sealed", e) }
        write { putString("push", closed) }; return user to new
    }

    private fun ending(): Set<String> = kept.getStringSet("ending", null).orEmpty()

    /** Sessions the server doesn't know the end of yet. [end] says whether it does now. */
    suspend fun ended(end: suspend (Session) -> Boolean) {
        for (sealed in ending()) {
            val old = try { open(sealed) } catch (_: IOException) { continue }
            // What nothing opens any more can't be ended from here.
            if (old == null || end(old)) synchronized(this) { kept.edit(now = true) { putStringSet("ending", ending() - sealed) } }
        }
    }

    private companion object { const val NAME = "session"; const val HOW = "AES/GCM/NoPadding" }
}
