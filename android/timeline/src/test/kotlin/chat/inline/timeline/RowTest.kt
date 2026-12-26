package chat.inline.timeline

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RowTest {
    private fun row(key: Long, here: Boolean = false, failed: Boolean = false) = Row(key, here, null, listOf(Piece("$key")), emptyList(), "", failed, here)
    private fun linked(vararg links: Pair<String, String>) = Row(1, false, null, links.map { (words, to) -> Piece(words, marks = listOf(Mark(0, words.length, Mark.Kind.Link, to))) }, emptyList(), "")

    @Test fun `the list goes to what was just written`() {
        val old = listOf(row(2), row(1))
        assertTrue(wentOut(old, listOf(row(9, here = true)) + old)); assertFalse(wentOut(old, listOf(row(3)) + old)); assertFalse(wentOut(emptyList(), old)); assertFalse(wentOut(old, emptyList()))
        // The newest one was deleted, and one written here is first now.
        assertFalse(wentOut(listOf(row(2), row(9, here = true)), listOf(row(9, here = true))))
    }

    @Test fun `one that wasn't sent is no reason to move until it is tried again`() {
        val failed = row(8, here = true, failed = true); val waiting = row(9, here = true)
        // The one above it was sent and takes its place among the messages.
        assertFalse(wentOut(listOf(waiting, failed, row(1)), listOf(failed, waiting, row(1))))
        assertTrue(wentOut(listOf(waiting, failed, row(1)), listOf(row(8, here = true), waiting, row(1))))
    }

    @Test fun `a screen reader can tell the links of a message apart`() {
        assertEquals(listOf("here, https://a" to "https://a", "here, https://b" to "https://b", "there" to "https://c"), linked("here" to "https://a", "here" to "https://b", "here" to "https://a", "there" to "https://c").links)
        assertEquals(31, linked(*Array(100) { "$it" to "https://$it" }).links.size)
    }
}
