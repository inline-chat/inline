package chat.inline.android

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.MessageEntity.Type
import org.junit.Test
import java.time.LocalDate
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What the screens decide by themselves. */
class ScreensTest {
    private val today = LocalDate.of(2026, 12, 27)
    private fun line(id: Long, title: String = "$id", daysAgo: Long = 0, pinned: Boolean = false) = ChatLine(id, Unknown, title, null, "", null, "", unread = false, muted = false, pinned = pinned, open = true, archived = false, space = null, day = today.minusDays(daysAgo))
    private fun shape(items: List<Item>) = items.map { when (it) { is Item.Title -> it.text; is Item.Chat -> "${it.line.id}${if (it.last) "." else ""}" } }

    @Test fun `the list has the pinned ones first, then days, months and years`() {
        val all = listOf(line(1, daysAgo = 90, pinned = true), line(2), line(3), line(4, daysAgo = 1), line(5, daysAgo = 3), line(6, daysAgo = 20), line(7, daysAgo = 26), line(8, daysAgo = 40), line(9, daysAgo = 400))
        assertEquals(listOf("pinned", "1.", "today", "2", "3.", "yesterday", "4.", "Thursday, Dec 24", "5.", "December", "6", "7.", "November", "8.", "2025", "9."), shape(Lists.parts(all, words, today)))
        assertEquals(listOf("pinned", "1.", "open_chats", "2", "3."), shape(Lists.open(all.take(3), words))); assertEquals(emptyList(), Lists.parts(emptyList(), words, today))
        // Out of order for a moment: no title twice, the list would fall over it.
        assertEquals(listOf("today", "2.", "yesterday", "4.", "3."), shape(Lists.parts(listOf(line(2), line(4, daysAgo = 1), line(3)), words, today)))
    }

    @Test fun `chats are found by the beginnings of their words`() {
        val all = listOf(line(1, "Design review"), line(2, "Café Plans"), line(3, "The design"), line(4, "نیلوفر"), line(5, "bug-fixes"))
        fun found(words: String) = find(words, all).map { it.id }
        assertEquals(listOf(1L, 3L), found("des")); assertEquals(listOf(1L), found("rev DESIGN")); assertEquals(listOf(2L), found("cafe")); assertEquals(listOf(4L), found("نیل")); assertEquals(listOf(5L), found("fix")); assertEquals(emptyList(), found("esign"))
    }

    @Test fun `a chat that is open below is gone back to`() {
        val way = Way(listOf(Place.Home, Place.Chat(1), Place.Info(1))); way.go(Place.Chat(2)); assertEquals(4, way.places.size)
        way.go(Place.Chat(1, message = 7)); assertEquals(listOf(Place.Home, Place.Chat(1, 7)), way.places.toList()); way.back(); way.back(); assertEquals(listOf<Place>(Place.Home), way.places.toList())
        way.go(Place.Settings); way.go(Place.Me); way.home(); assertEquals(listOf<Place>(Place.Home), way.places.toList())
        for (place in listOf(Place.Home, Place.Archive, Place.Chat(-4), Place.Info(5), Place.Add(6), Place.Settings, Place.Me, Place.Look, Place.Devices, Place.Parts)) assertEquals(place, Place.of(Place.text(place))); assertNull(Place.of("something from a newer version"))
    }

    // ---- writing ----

    private fun Writing.type(text: String) = write(TextFieldValue(text, TextRange(text.length)))

    @Test fun `what is sent stays in the field until the list takes it`() {
        val writing = Writing("a draft"); assertFalse(writing.touched); writing.type("hello"); assertTrue(writing.touched)
        val clear = assertNotNull(writing.go()); assertEquals("hello", writing.text); assertEquals("", writing.draft()); assertNull(writing.go())
        // The next one is begun before it is taken.
        writing.type("hello again"); writing.take(); assertEquals(" again", writing.text); clear(); assertEquals(" again", writing.text)
        writing.type(" "); assertNull(writing.go())
        writing.type("full"); writing.go(); writing.stay(); assertEquals("full", writing.draft())
    }

    @Test fun `an edit puts aside what was begun`() {
        val writing = Writing("begun"); val message = Message(id = 3, message = "old text"); writing.edit(message); assertEquals("old text", writing.text); assertEquals("begun", writing.draft())
        writing.edit(Message(id = 4, message = "another")); assertEquals("begun", writing.draft()); writing.stop(); assertEquals("begun", writing.text); assertNull(writing.editing)
        writing.edit(message); writing.reply(Message(id = 5)); assertNull(writing.editing); assertEquals(5, writing.answering?.id); assertEquals("begun", writing.text)
        writing.go(); writing.take(); assertNull(writing.answering); assertEquals("", writing.text)
    }

    @Test fun `a message is edited as it would be written`() {
        fun message(text: String, vararg marks: Pair<String, MessageEntity>) = Message(message = text, entities = MessageEntities(marks.map { (of, mark) -> mark.copy(offset = text.indexOf(of).toLong(), length = of.length.toLong()) }))
        fun mark(type: Type) = MessageEntity(type = type)
        assertEquals("some **bold** and _thin_ `code`", Source.of(message("some bold and thin code", "bold" to mark(Type.TYPE_BOLD), "thin" to mark(Type.TYPE_ITALIC), "code" to mark(Type.TYPE_CODE))))
        assertEquals("**all _of_ it**", Source.of(message("all of it", "of" to mark(Type.TYPE_ITALIC), "all of it" to mark(Type.TYPE_BOLD)))); assertEquals("**a** b", Source.of(message("a b", "a " to mark(Type.TYPE_BOLD))))
        assertEquals("[here](https://a.b)", Source.of(message("here", "here" to MessageEntity(type = Type.TYPE_TEXT_URL, text_url = MessageEntity.MessageEntityTextUrl("https://a.b")))))
        assertEquals("x\n```kt\nval a\n```", Source.of(message("x\nval a", "val a" to MessageEntity(type = Type.TYPE_PRE, pre = MessageEntity.MessageEntityPre("kt"))))); assertEquals("plain", Source.of(Message(message = "plain")))
    }

    @Test fun `who was mentioned stays mentioned`() {
        val old = Message(message = "hi @sara and @ken", entities = MessageEntities(listOf(MessageEntity(type = Type.TYPE_MENTION, offset = 3, length = 5), MessageEntity(type = Type.TYPE_MENTION, offset = 13, length = 4), MessageEntity(type = Type.TYPE_BOLD, offset = 0, length = 2))))
        assertEquals(listOf(11L to 5L), Source.kept(old, "good news, @sara")?.entities?.map { it.offset to it.length }); assertNull(Source.kept(old, "nobody"))
    }
}
