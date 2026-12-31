package chat.inline.android

import androidx.compose.runtime.saveable.SaverScope
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.MessageEntity.Type
import chat.inline.protocol.User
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

    @Test fun `the pages of a chat that is gone go with it`() {
        val way = Way(listOf(Place.Home, Place.Chat(1), Place.Info(1), Place.Chat(2), Place.Info(2), Place.Add(2))); assertEquals(2, way.chat); way.without(2)
        assertEquals(listOf(Place.Home, Place.Chat(1), Place.Info(1)), way.places.toList()); assertEquals(1, way.chat); way.without(1); assertEquals(listOf<Place>(Place.Home), way.places.toList()); assertNull(way.chat)
    }

    // ---- writing ----

    /** As it is after the phone was turned. */
    private fun Writing.turned(): Writing { val scope = object : SaverScope { override fun canBeSaved(value: Any) = true }; val saved = with(Writing.saver { null }) { scope.save(this@turned) }; return Writing.saver { null }.restore(saved!!)!! }

    @Test fun `what is answered or edited is still there after the phone was turned`() {
        val writing = Writing("begun"); assertEquals("begun", writing.turned().text)
        writing.reply(Message(id = 5, message = "hi")); var now = writing.turned(); assertEquals(5L, now.answering?.id); assertEquals("begun", now.text); assertTrue(!now.wants())
        writing.edit(Message(id = 3, message = "old text")); writing.type("new text"); now = writing.turned(); assertEquals(3L, now.editing?.id); assertEquals("new text", now.text); now.stop(); assertEquals("begun", now.text)
        writing.edit(Message(id = 3, message = "old text")); writing.type(""); now = writing.turned(); assertEquals(3L, now.editing?.id); assertEquals("", now.text)
        // Nothing of one that was just sent.
        val sent = Writing("yes"); sent.reply(Message(id = 5)); sent.go(); now = sent.turned(); assertNull(now.answering); assertEquals("", now.text)
    }

    @Test fun `an edit that came to nothing comes back, but not over something else`() {
        val writing = Writing(""); val message = Message(id = 3, message = "old text"); writing.again(message, "new text"); assertEquals(3L, writing.editing?.id); assertEquals("new text", writing.text); assertEquals(0, writing.wanted)
        val other = Writing("begun"); other.again(message, "new text"); assertNull(other.editing); assertEquals("begun", other.text)
    }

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

    @Test fun `an edit that came to nothing while nobody was there is found by who comes back`() {
        val writing = Writing(""); writing.again(Message(id = 3, message = "old text"), "new text"); writing.anew(); assertEquals("new text", writing.text); assertEquals(3L, writing.editing?.id)
        // Left once more, it is as any other edit that wasn't finished.
        writing.anew(); assertNull(writing.editing); assertEquals("", writing.text)
        writing.again(Message(id = 3, message = "old text"), "new text"); writing.stop(); writing.edit(Message(id = 4, message = "another")); writing.anew(); assertNull(writing.editing)
    }

    @Test fun `who has no username is mentioned by name, wherever the name goes`() {
        val mina = User(id = 8, first_name = "Mina", last_name = "Aro"); val writing = Writing(""); writing.type("ask @mi"); assertEquals("mi", writing.mentioning); writing.mention(mina)
        assertEquals("ask @Mina Aro ", writing.text); assertEquals(listOf(Named(4, 9, 8)), writing.named); assertEquals(writing.named, writing.turned().named)
        writing.type("Please ask @Mina Aro "); assertEquals(listOf(Named(11, 9, 8)), writing.named); writing.type("Please ask @Mina Aro about it"); assertEquals(listOf(Named(11, 9, 8)), writing.named)
        // Put aside with the words, and back with them.
        writing.edit(Message(id = 3, message = "old")); assertEquals(emptyList(), writing.named); assertEquals(1, writing.turned().apply { stop() }.named.size); writing.stop(); assertEquals(listOf(Named(11, 9, 8)), writing.named)
        writing.quote(Message(id = 5), "one\ntwo"); assertEquals("> one\n> two\n\nPlease ask @Mina Aro about it", writing.text); assertEquals("@Mina Aro", writing.named.single().let { writing.text.substring(it.from, it.from + it.length) }); assertEquals(5L, writing.answering?.id)
        // Another name is another person.
        writing.type(writing.text.replace("Mina", "Mia")); assertEquals(emptyList(), writing.named)
        writing.type("hi @sa"); writing.mention(User(id = 2, first_name = "Sara", username = "sara")); assertEquals("hi @sara ", writing.text); assertEquals(emptyList(), writing.named)
    }

    @Test fun `names in every script are looked for`() {
        val writing = Writing(""); fun asked(text: String): String? { writing.write(TextFieldValue(text, TextRange(text.length))); return writing.mentioning }
        for (name in listOf("रा", "กั", "Jean-L", "O'B", "O’B", "sara.k", "a_1", "")) assertEquals(name, asked("hi @$name")); assertNull(asked("me@home")); assertNull(asked("@a b")); assertNull(asked("@a@b"))
    }

    @Test fun `who is mentioned is kept with a draft`() {
        val names = listOf(Named(4, 9, 8), Named(20, 3, 9)); val writing = Writing("ask @Mina Aro about it", names.take(1)); assertEquals(names.take(1), writing.names())
        writing.edit(Message(id = 3, message = "old")); assertEquals(names.take(1), writing.names()); writing.stop(); writing.go(); assertEquals(emptyList(), writing.names())
        val kept = Memory(); Drafts(kept).set(5, "a", names); assertEquals(names, Drafts(kept).names(5)); assertEquals(mapOf(5L to "a"), Drafts(kept).all.value); Drafts(kept).set(5, "a", names.take(1)); assertEquals(names.take(1), Drafts(kept).names(5))
        Drafts(kept).set(5, "a"); assertEquals(emptyList(), Drafts(kept).names(5)); Drafts(kept).set(5, "a", names); Drafts(kept).set(5, " "); assertTrue(kept.all.isEmpty())
    }

    @Test fun `mentions that are gone are gone, and the others move`() {
        val all = listOf(Named(0, 2, 1), Named(5, 2, 2)); val old = "@a or @b!".replace(" or ", "...") // "@a...@b!"
        assertEquals("@a...@b!", old); assertEquals(all, Writing.moved(all, old, "@a...@b!?")); assertEquals(listOf(Named(0, 2, 1), Named(3, 2, 2)), Writing.moved(all, old, "@a.@b!")); assertEquals(listOf(Named(0, 2, 1)), Writing.moved(all, old, "@a...@!"))
        assertEquals(listOf(Named(3, 2, 2)), Writing.moved(all, old, "...@b!")); assertEquals(emptyList(), Writing.moved(all, old, "")); assertEquals(listOf(Named(1, 2, 1), Named(6, 2, 2)), Writing.moved(all, old, "x$old"))
    }

    @Test fun `a command is all that is written`() {
        val writing = Writing(""); fun asked(text: String, at: Int = text.length): String? { writing.write(TextFieldValue(text, TextRange(at))); return writing.commanding }
        assertEquals("", asked("/")); assertEquals("mod", asked("/mod")); assertEquals("mo", asked("/mo ", 3)); assertNull(asked("/model ")); assertNull(asked("see /mod")); assertNull(asked("/mo del", 3)); assertNull(asked("/usr/bin")); assertNull(asked("mod"))
        asked("/mo"); writing.command(Command("/model", "name", "")); assertEquals("/model ", writing.text); assertNull(writing.commanding); assertFalse(writing.owes())
        writing.command(Command("/clear", null, "")); assertEquals("/clear ", writing.text); assertTrue(writing.owes()); assertFalse(writing.owes()); writing.edit(Message(id = 3, message = "/mo")); assertNull(writing.commanding)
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
