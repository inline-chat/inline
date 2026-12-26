package chat.inline.android

import chat.inline.core.data.Line
import chat.inline.core.data.Sending
import chat.inline.fixtures.Written
import chat.inline.protocol.Block
import chat.inline.protocol.BlockContent
import chat.inline.protocol.BlockWidget
import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.timeline.Mark
import chat.inline.timeline.Piece
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class RowsTest {
    private val words = Words("sending", "not sent", "photo", "video", "voice", "file", "unknown", "nobody") { "t$it" }
    private fun one(message: Message) = rows(listOf(Line(1, message)), null, words).single()
    private fun marked(text: String, type: MessageEntity.Type, offset: Long, length: Long) = Message(message = text, entities = MessageEntities(listOf(MessageEntity(type = type, offset = offset, length = length))))

    @Test fun `blocks cut the text and the marks in it`() {
        val (text, blocks) = Written().title("Title").text("some bold text").code("code()").list("first", "second").whole()
        fun mark(type: MessageEntity.Type, of: String) = MessageEntity(type = type, offset = text.indexOf(of).toLong(), length = of.length.toLong())
        // The server marks a block of code as well.
        val row = one(Message(message = text, block_content = blocks, entities = MessageEntities(listOf(mark(MessageEntity.Type.TYPE_BOLD, "bold"), mark(MessageEntity.Type.TYPE_PRE, "code()")))))
        assertEquals(
            listOf(Piece("Title", Piece.Kind.Title), Piece("some bold text", marks = listOf(Mark(5, 9, Mark.Kind.Bold))), Piece("code()", Piece.Kind.Code), Piece("first", lead = "1."), Piece("second", lead = "2.")), row.pieces,
        )
    }

    @Test fun `a message whose writer has no name yet doesn't seem to be from the one before`() {
        // Newest first.
        val lines = listOf(3L, 3L, 2L, 1L, 2L).mapIndexed { i, who -> Line(10L - i, Message(id = 10L - i, from_id = who, message = "x", out_ = who == 1L)) }
        assertEquals(listOf(null, " ", "Bob", null, "Bob"), rows(lines, mapOf(2L to "Bob"), words).map { it.sender }); assertEquals("x, t0", rows(lines, mapOf(2L to "Bob"), words)[1].spoken)
        assertEquals(setOf<String?>(null), rows(lines, null, words).map { it.sender }.toSet())
    }

    @Test fun `a block from the future shows the whole text`() {
        val blocks = BlockContent(listOf(Block(widget = BlockWidget())))
        assertEquals(listOf(Piece("all of it")), one(Message(message = "all of it", block_content = blocks)).pieces)
        assertEquals("unknown", one(Message(block_content = blocks)).pieces.single().text)
    }

    @Test fun `marks outside the text do no harm`() {
        assertEquals(listOf(Mark(3, 5, Mark.Kind.Link)), one(marked("hello", MessageEntity.Type.TYPE_MENTION, 3, 100)).pieces.single().marks)
        assertTrue(one(marked("hello", MessageEntity.Type.TYPE_URL, 9, 5)).pieces.single().marks.isEmpty())
    }

    @Test fun `links go to web pages and mails only`() {
        fun link(text: String, type: MessageEntity.Type, url: String? = null) = one(Message(message = text, entities = MessageEntities(listOf(MessageEntity(type = type, offset = 0, length = text.length.toLong(), text_url = url?.let { MessageEntity.MessageEntityTextUrl(it) }))))).pieces.single().marks.single().link
        assertEquals("https://inline.chat", link("https://inline.chat", MessageEntity.Type.TYPE_URL)); assertEquals("https://inline.chat", link("inline.chat", MessageEntity.Type.TYPE_URL))
        assertEquals("mailto:a@b.c", link("a@b.c", MessageEntity.Type.TYPE_EMAIL)); assertEquals("HTTPS://x.y", link("here", MessageEntity.Type.TYPE_TEXT_URL, "HTTPS://x.y"))
        for (other in listOf("intent://x", "file:///x", "tel:1", "javascript:x", "")) assertNull(link("here", MessageEntity.Type.TYPE_TEXT_URL, other)); assertNull(link("intent://x", MessageEntity.Type.TYPE_URL))
    }

    @Test fun `addresses that are just written out are links too`() {
        fun links(text: String, vararg entities: MessageEntity) = one(Message(message = text, entities = MessageEntities(entities.toList()))).pieces.single().marks.mapNotNull { it.link }
        assertEquals(listOf("https://inline.chat"), links("See https://inline.chat.")); assertEquals(listOf("http://a.b/c?d=e#f", "https://x.y"), links("(http://a.b/c?d=e#f), https://x.y!"))
        assertEquals(listOf("https://a.b/c_(d)"), links("(https://a.b/c_(d))")); assertEquals(emptyList(), links("https:// and Sync.kt or xhttps://a.b"))
        for (sentence in listOf("“See https://a.b/c”", "«https://a.b/c».", "‘https://a.b/c’,", "“https://a.b/c”—yes", "‹https://a.b/c›", "हाँ https://a.b/c।", "دیکھیں https://a.b/c۔", "هل رأيت https://a.b/c؟")) assertEquals(listOf("https://a.b/c"), links(sentence), sentence)
        assertEquals(listOf("https://a.b/it’s"), links("https://a.b/it’s"))
        assertEquals(listOf("https://a.b/c"), links("詳細はhttps://a.b/c。詳しくは")); assertEquals(listOf("https://a"), links("https://a" + ")".repeat(90_000)))
        assertEquals(emptyList(), links("https://a.b", MessageEntity(type = MessageEntity.Type.TYPE_CODE, offset = 0, length = 11)))
    }

    @Test fun `a name stands on the first of several`() {
        fun by(id: Long, who: Long) = Line(id, Message(id = id, from_id = who, message = "$id", date = id))
        val rows = rows(listOf(by(4, 2), by(3, 2), by(2, 3), by(1, 2)), mapOf(2L to "Sara", 3L to "Kenji"), words)
        assertEquals(listOf(null, "Sara", "Kenji", "Sara"), rows.map { it.sender }); assertEquals("t4", rows.first().note)
        assertNull(rows(listOf(by(1, 2)), null, words).single().sender)
        val failed = rows(listOf(Line(9, Message(message = "x", out_ = true), Sending.Failed)), emptyMap(), words).single(); assertEquals("not sent", failed.note); assertTrue(failed.failed)
        // Its key stays when it was sent, and says that it was written here.
        assertTrue(failed.here); assertTrue(one(Message(id = 7, out_ = true)).here); assertFalse(rows(listOf(by(1, 2)), emptyMap(), words).single().here)
    }
}
