package chat.inline.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class JsonTest {
    @Test fun `all kinds of values`() {
        assertEquals(mapOf("a" to listOf(1L, -2.5, 1e3, true, false, null), "b" to mapOf("c" to ""), "d" to emptyList<Any>(), "e" to emptyMap<String, Any>()), readJson(""" { "a" : [1, -2.5, 1e3, true ,false,null], "b":{"c":""},"d":[ ],"e":{ } } """))
        assertEquals(Long.MAX_VALUE, readJson("9223372036854775807")); assertEquals("x", readJson("\"x\"")); assertEquals(0L, readJson("0"))
        assertEquals("\"\\/\b\u000C\n\r\t é 👍 سلام", readJson("\"\\\"\\\\\\/\\b\\f\\n\\r\\t \\u00e9 \\uD83D\\udc4d سلام\""))
        assertEquals(mapOf("a" to 2L), readJson("""{"a":1,"a":2}"""))
    }

    @Test fun `what isn't JSON, and what is cut off anywhere`() {
        for (bad in listOf("", " ", "{", "[1,]", "{\"a\":1,}", "{a:1}", "{\"a\" 1}", "[1 2]", "01", "+1", "1.", ".5", "1e", "-", "tru", "nul", "'a'", "\"a", "\"\\x\"", "\"\\u12g4\"", "\"\\u٠٠٤١\"", "\"a\nb\"", "1 2", "{} x", "<html>", "\uFEFF{}", "NaN")) assertFailsWith<NotJson>(bad) { readJson(bad) }
        val whole = """{"ok":true,"result":{"userId":7,"token":"7:a\u0062c","list":[1.5,null]}}"""
        for (length in 0 until whole.length) assertFailsWith<NotJson>("$length") { readJson(whole.take(length)) }
        // Deeper than the stack would hold.
        assertFailsWith<NotJson> { readJson("[".repeat(1_000_000)) }
    }

    @Test fun `what is written is read back, whatever it is`() {
        val all = mapOf("plain" to "a@b.c", "quote\"" to "\\ \" /", "lines" to "a\nb\t\u0000\u001f\u007f", "signs" to "é سلام 👩‍👩‍👧 \u2028", "half" to "\uD83D", "" to "")
        assertEquals<Any?>(all, readJson(writeJson(all))); assertEquals("{}", writeJson(emptyMap()))
        // Half a sign has no bytes of its own. This way it still arrives.
        assertEquals<Any?>(all, readJson(String(writeJson(all).toByteArray())))
    }

    @Test fun `an error doesn't repeat the text`() = assertEquals("not JSON", assertFailsWith<NotJson> { readJson("{\"token\":\"secret\"") }.message)
}
