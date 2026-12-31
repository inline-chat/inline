package chat.inline.core

/** Says nothing about the text, which can hold a token. */
internal class NotJson : IllegalArgumentException("not JSON")

/** What the server's few answers in JSON hold: objects are maps, lists are lists, whole numbers are Long, and others Double. Throws [NotJson]. */
internal fun readJson(text: String): Any? = JsonReader(text).all()

/** An object of nothing but text. */
internal fun writeJson(fields: Map<String, String>): String = fields.entries.joinToString(",", "{", "}") { (name, value) -> quoted(name) + ":" + quoted(value) }

private fun quoted(text: String) = buildString(text.length + 2) {
    append('"')
    for (sign in text) when { sign == '"' || sign == '\\' -> append('\\').append(sign); sign < ' ' || sign.isSurrogate() -> append("\\u").append(sign.code.toString(16).padStart(4, '0')); else -> append(sign) }
    append('"')
}

private class JsonReader(private val text: String) {
    private var at = 0

    private fun no(): Nothing = throw NotJson()
    /** The next sign that isn't a space. */
    private fun peek(): Char { while (at < text.length && text[at] in SPACES) at++; return if (at < text.length) text[at] else no() }
    private fun take(sign: Char) { if (peek() == sign) at++ else no() }

    fun all(): Any? { val all = value(0); while (at < text.length) if (text[at++] !in SPACES) no(); return all }

    private fun value(depth: Int): Any? {
        // Each level takes some of the stack, and there is only so much of it.
        if (depth > 100) no()
        return when (peek()) {
            '{' -> LinkedHashMap<String, Any?>().also { all -> each('}') { peek(); val name = string(); take(':'); all[name] = value(depth + 1) } }
            '[' -> ArrayList<Any?>().also { all -> each(']') { all += value(depth + 1) } }
            '"' -> string()
            't' -> word("true", true); 'f' -> word("false", false); 'n' -> word("null", null)
            else -> number()
        }
    }

    private inline fun each(end: Char, one: () -> Unit) {
        at++
        if (peek() == end) { at++; return }
        while (true) { one(); when (peek()) { ',' -> at++; end -> { at++; return }; else -> no() } }
    }

    private fun word(word: String, value: Any?): Any? = if (text.startsWith(word, at)) { at += word.length; value } else no()

    private fun number(): Any { val found = NUMBER.matchAt(text, at)?.value ?: no(); at += found.length; return found.toLongOrNull() ?: found.toDouble() }

    private fun string(): String {
        take('"'); val out = StringBuilder()
        while (true) {
            val sign = next()
            when { sign == '"' -> return out.toString(); sign < ' ' -> no(); sign != '\\' -> out.append(sign); else -> out.append(when (val what = next()) { '"', '\\', '/' -> what; 'b' -> '\b'; 'f' -> '\u000C'; 'n' -> '\n'; 'r' -> '\r'; 't' -> '\t'; 'u' -> code(); else -> no() }) }
        }
    }
    private fun next(): Char = if (at < text.length) text[at++] else no()
    private fun code(): Char { var code = 0; repeat(4) { val digit = DIGITS.indexOf(next().lowercaseChar()); if (digit < 0) no(); code = code * 16 + digit }; return code.toChar() }

    private companion object { const val SPACES = " \t\r\n"; const val DIGITS = "0123456789abcdef"; val NUMBER = Regex("-?(0|[1-9][0-9]*)(\\.[0-9]+)?([eE][+-]?[0-9]+)?") }
}
