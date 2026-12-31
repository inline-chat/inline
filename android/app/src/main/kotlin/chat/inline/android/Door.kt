package chat.inline.android

/**
 * Where a link into Inline leads. Anybody can write one, and any app or page can open it: it says only where to go, and
 * whatever it would change is asked for first.
 */
sealed interface Door {
    data class Chat(val id: Long, val message: Long? = null) : Door
    data class Person(val id: Long) : Door
    /** A space that is open to all, by its public name. */
    data class Public(val name: String) : Door
    /** An invitation into a space. */
    data class Invited(val token: String) : Door

    companion object {
        private val web = Regex("https?://inline\\.chat/(c|s|invite)/([^/?#]+)/?(?:[?#].*)?", RegexOption.IGNORE_CASE)
        private val own = Regex("(?:inline|in)://(chat|thread|user|join)/([^?#]*?)/?(?:[?#].*)?", RegexOption.IGNORE_CASE)
        private val name = Regex("[A-Za-z0-9][A-Za-z0-9_-]{1,63}"); private val token = Regex("iv1_[A-Za-z0-9_-]{43}")

        /** Null: it is none of ours, or it isn't written as ours are. */
        fun of(link: String): Door? {
            if (link.length > 500) return null
            web.matchEntire(link)?.destructured?.let { (kind, what) -> return when (kind.lowercase()) { "c" -> number(what)?.let { Chat(it) }; "s" -> public(what.removePrefix("%40").removePrefix("@")); else -> invited(what) } }
            val (kind, rest) = own.matchEntire(link)?.destructured ?: return null; val parts = rest.split('/')
            return when (kind.lowercase()) {
                "user" -> parts.singleOrNull()?.let(::number)?.let(::Person)
                "join" -> if (parts.size != 2) null else when (parts[0].lowercase()) { "public" -> public(parts[1]); "invite" -> invited(parts[1]); else -> null }
                else -> { val id = number(parts[0]) ?: return null; when { parts.size == 1 -> Chat(id); parts.size == 3 && parts[1] == "message" -> number(parts[2])?.let { Chat(id, it) }; else -> null } }
            }
        }
        private fun number(text: String) = text.takeIf { it.isNotEmpty() && it[0] in '1'..'9' && it.all { sign -> sign in '0'..'9' } }?.toLongOrNull()
        private fun public(text: String) = text.takeIf(name::matches)?.let(::Public)
        private fun invited(text: String) = text.takeIf(token::matches)?.let(::Invited)
    }
}
