package chat.inline.timeline

import chat.inline.ui.Face
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RowTest {
    private fun row(key: Long, here: Boolean = false, failed: Boolean = false) = Row(key, out = here, pieces = listOf(Piece("$key")), state = if (failed) Row.State.Failed else null, here = here)
    private fun linked(vararg links: Pair<String, String>) = Row(1, pieces = links.map { (words, to) -> Piece(words, marks = listOf(Mark(0, words.length, Mark.Kind.Link, to))) })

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
        fun links(row: Row) = row.touches.map { (say, spot) -> say to (spot as Spot.Link).to }
        assertEquals(listOf("here" to "https://a", "here, https://b" to "https://b", "there" to "https://c"), links(linked("here" to "https://a", "here" to "https://b", "here" to "https://a", "there" to "https://c")))
        assertEquals(31, linked(*Array(100) { "$it" to "https://$it" }).touches.size)
    }

    @Test fun `a screen reader can do what a finger can`() {
        val row = Row(1, pieces = listOf(Piece("Working", Piece.Kind.Small, fold = Fold(0, true))), quote = Quote(2, "Sara", "hi", ""), pictures = listOf(Picture("", 1, 1, "Photo", key = 1), Picture("", 1, 1, "Photo", key = 2)), files = listOf(Attached("a.pdf", "1 kB", 3)), cards = listOf(Card("https://a", "A page", null)), buttons = listOf(listOf(Press("yes", "Yes"), Press("no", "No"))), replies = Replies(7, "2 replies"))
        assertEquals(listOf("Sara: hi", "Photo 1", "Photo 2", "a.pdf", "Working", "A page", "Yes", "No", "2 replies"), row.touches.map { it.first })
    }

    @Test fun `nothing but a few emoji stands large`() {
        fun one(text: String, change: Row.() -> Row = { this }) = Row(1, pieces = listOf(Piece(text))).change().emoji
        assertEquals(1, one("👍")); assertEquals(2, one("👩‍👩‍👧 ❤️")); assertEquals(1, one("🇮🇷")); assertEquals(1, one("👋🏽")); assertEquals(0, one("ok 👍")); assertEquals(0, one("1")); assertEquals(0, one(""))
        // What they answer stands over them.
        assertEquals(1, one("👍") { copy(quote = Quote(2, "Sara", "hi", "")) }); assertEquals(0, one("👍") { copy(state = Row.State.Failed) })
    }

    @Test fun `a screen reader says all of it, and who wrote it`() {
        assertEquals("Sara, You: hi, Photo, hello, 👍 2, 10:00", Row(1, pieces = listOf(Piece("hello")), sender = "Sara", quote = Quote(2, "You", "hi", ""), pictures = listOf(Picture("", 1, 1, "Photo")), reactions = listOf(Reaction("👍", 2, false)), time = "10:00").spoken)
        assertEquals("hello, 10:00, Failed to send", Row(1, out = true, pieces = listOf(Piece("hello")), time = "10:00", state = Row.State.Failed, unsent = "Failed to send").spoken)
        // The second of several has no name on it.
        assertEquals("Kenji, hello", Row(1, pieces = listOf(Piece("hello")), face = Face.person("Kenji", "", "")).spoken)
    }
}
