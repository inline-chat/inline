package chat.inline.core.engine.secure

import java.io.IOException

/** What lets this phone speak for an account in V3. Never log it. */
class SecureKeys internal constructor(
    val user: Long,
    /** The session on the server that the permanent key belongs to. Null: we may have asked for that, and don't know. */
    internal val session: Long?,
    /** For as long as the session lasts. It vouches for temporary ones and carries nothing else. */
    internal val permanent: Kept,
    /** For a day at most, and for everything. */
    internal val temporary: Kept? = null,
    /** The server asked sessions that have a token too to stay with V2 for now. */
    internal val plain: Boolean = false,
) {
    /** [expires] in the server's seconds. */
    internal class Kept(val key: AuthKey, val salt: Long, val expires: Int? = null) { constructor(made: Agreed) : this(made.key, made.salt, made.expires) }

    internal fun with(temporary: Kept? = this.temporary, plain: Boolean = this.plain) = SecureKeys(user, session, permanent, temporary, plain)
    override fun toString() = "SecureKeys($user)"

    /** All of it, to be sealed and written down. */
    fun bytes(): ByteArray = pack(FORM, user, session ?: 0L, if (plain) 1 else 0, permanent.key.bytes, permanent.salt, *temporary?.let { arrayOf<Any>(it.key.bytes, it.salt, it.expires!!) }.orEmpty())

    companion object {
        private const val FORM = 1

        /** Null when it is something else, such as what a newer app wrote. */
        fun from(bytes: ByteArray): SecureKeys? = try {
            Reader(bytes).run {
                need(int() == FORM, "another form")
                val user = long(); val session = long().takeIf { it != 0L }; val plain = int() == 1; val permanent = Kept(AuthKey(raw(256)), long())
                SecureKeys(user, session, permanent, if (at == bytes.size) null else Kept(AuthKey(raw(256)), long(), int()), plain).also { end() }
            }
        } catch (_: IOException) { null }
    }
}

/** Where the keys of one session are kept on the phone. */
interface Keys {
    /** Null when there are none, or what is there can't be opened ever again. Throws an [IOException] when the phone can't say right now: they are still there then, and must not be replaced. */
    suspend fun load(): SecureKeys?

    /** Returns when they are kept. Throws an [IOException] when the phone can't, and what was kept before stays. Throws a CancellationException once the session was ended here: nothing may be written after that. */
    suspend fun keep(new: SecureKeys)
}
