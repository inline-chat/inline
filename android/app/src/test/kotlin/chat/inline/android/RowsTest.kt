package chat.inline.android

import chat.inline.core.data.Line
import chat.inline.core.data.Lines
import chat.inline.core.data.Sending
import chat.inline.fixtures.acked
import chat.inline.fixtures.Written
import chat.inline.protocol.Block
import chat.inline.protocol.BlockContent
import chat.inline.protocol.BlockFormField
import chat.inline.protocol.BlockFormText
import chat.inline.protocol.BlockWidget
import chat.inline.protocol.Document
import chat.inline.protocol.Message
import chat.inline.protocol.MessageAction
import chat.inline.protocol.MessageActionCallback
import chat.inline.protocol.MessageActionRow
import chat.inline.protocol.MessageActions
import chat.inline.protocol.MessageAttachment
import chat.inline.protocol.MessageAttachments
import chat.inline.protocol.MessageDocument
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import chat.inline.protocol.MessageFwdHeader
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.MessageNudge
import chat.inline.protocol.MessagePhoto
import chat.inline.protocol.MessageReactions
import chat.inline.protocol.Photo
import chat.inline.protocol.PhotoSize
import chat.inline.protocol.Reaction
import chat.inline.protocol.UrlPreview
import chat.inline.protocol.User
import chat.inline.timeline.Attached
import chat.inline.timeline.Mark
import chat.inline.timeline.Piece
import chat.inline.timeline.Press
import chat.inline.timeline.Row
import java.time.LocalDate
import java.time.ZoneId
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import org.junit.Test

class RowsTest {
    private val today = LocalDate.of(2026, 12, 27)
    /** At a time of [today], or some days before it. */
    private fun at(hour: Int, minute: Int = 0, daysAgo: Long = 0) = today.minusDays(daysAgo).atTime(hour, minute).atZone(ZoneId.systemDefault()).toEpochSecond()
    private fun rows(lines: List<Line>, complete: Boolean = false, around: Around = Around(1, direct = false, today = today)) = Rows(words).of(Lines(lines, if (complete) 0 else 1, more = false), around)
    private fun one(message: Message, around: Around = Around(1, direct = true, today = today)) = rows(listOf(Line(1, message)), around = around).single()
    private fun by(id: Long, who: Long, date: Long = at(10), change: Message.() -> Message = { this }) = Line(id, Message(id = id, from_id = who, message = "$id", date = date, out_ = who == 1L).change())
    private val people = mapOf(2L to User(id = 2, first_name = "Sara"), 3L to User(id = 3, first_name = "Kenji", last_name = "Ito"))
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

    @Test fun `a block from the future shows the whole text`() {
        val blocks = BlockContent(listOf(Block(widget = BlockWidget())))
        assertEquals(listOf(Piece("all of it")), one(Message(message = "all of it", block_content = blocks)).pieces)
        assertEquals("unknown_content", one(Message(block_content = blocks)).pieces.single().text)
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
        assertEquals(listOf("copy:https://a.b"), links("https://a.b", MessageEntity(type = MessageEntity.Type.TYPE_CODE, offset = 0, length = 11)))
    }

    @Test fun `a name stands on the first of several, and a face beside the last`() {
        val rows = rows(listOf(by(5, 1), by(4, 2), by(3, 2), by(2, 3), by(1, 2)), around = Around(1, direct = false, people = people, today = today))
        assertEquals(listOf(null, null, "Sara", "Kenji Ito", "Sara"), rows.map { it.sender }); assertEquals(listOf(true, false, true, true, true), rows.map { it.first }); assertEquals(listOf(true, true, false, true, true), rows.map { it.last })
        assertEquals(listOf(null, "Sara", "Sara", "Kenji", "Sara"), rows.map { it.face?.seed?.substringBefore(' ') })
        // Between two people nobody has to be told who writes.
        assertTrue(rows(listOf(by(4, 2), by(3, 1)), around = Around(1, direct = true, people = people, today = today)).all { it.sender == null && it.face == null })
    }

    @Test fun `a message whose writer has no name yet doesn't seem to be from the one before`() {
        val rows = rows(listOf(by(5, 3), by(4, 3), by(3, 2), by(2, 1), by(1, 2)), around = Around(1, direct = false, people = people - 3L, today = today))
        assertEquals(listOf(null, " ", "Sara", null, "Sara"), rows.map { it.sender })
    }

    @Test fun `several of one person hold together for five minutes and a day`() {
        fun apart(newer: Long, older: Long) = rows(listOf(by(2, 2, newer), by(1, 2, older)))[0].first
        assertFalse(apart(at(10, 5), at(10))); assertTrue(apart(at(10, 6), at(10))); assertTrue(apart(at(0, 1), at(23, 59, 1)))
    }

    @Test fun `each day has its line, and the oldest one only when nothing is before it`() {
        val lines = listOf(by(4, 2, at(9)), by(3, 2, at(8)), by(2, 2, at(12, 0, 1)), by(1, 2, at(12, 0, 5)))
        fun shape(rows: List<Row>) = rows.map { if (it.kind == Row.Kind.Day) it.time else it.key.toString() }
        assertEquals(listOf("4", "3", "today", "2", "yesterday", "1"), shape(rows(lines))); assertEquals(listOf("4", "3", "today", "2", "yesterday", "1", "Tuesday, Dec 22"), shape(rows(lines, complete = true)))
        // The rows of the list are told apart by their keys, also when someone's clock was wrong.
        val wrong = rows(listOf(by(3, 2, at(9)), by(2, 2, at(9, 0, 1)), by(1, 2, at(9))), complete = true); assertEquals(wrong.size, wrong.map { it.key }.toSet().size)
    }

    @Test fun `what is new begins under a line`() {
        fun line(read: Long, complete: Boolean = false, vararg lines: Line) = rows(lines.toList(), complete, Around(1, direct = false, read = read, today = today)).let { all -> all.indexOfFirst { it.kind == Row.Kind.Unread }.let { if (it < 0) null else all[it - 1].id } }
        assertEquals(3L, line(2, false, by(4, 2), by(3, 2), by(2, 2))); assertNull(line(4, false, by(4, 2), by(3, 2)))
        // One's own message isn't new to oneself, and the first new one may not be here yet.
        assertEquals(4L, line(2, false, by(4, 2), by(3, 1), by(2, 2))); assertNull(line(1, false, by(4, 2), by(3, 2))); assertEquals(3L, line(0, true, by(4, 2), by(3, 2)))
    }

    @Test fun `what isn't sent says so, and keeps its key when it is`() {
        val failed = one(Message(message = "x", out_ = true)).copy(); assertEquals(Row.State.Sent, failed.state)
        val rows = rows(listOf(Line(9, Message(message = "x", out_ = true), Sending.Failed), Line(8, Message(message = "y", out_ = true), Sending.OnItsWay), Line(7, Message(id = 20, message = "z", out_ = true)), by(6, 2)))
        assertEquals(listOf(Row.State.Failed, Row.State.Sending, Row.State.Sent, null), rows.filter { it.kind == Row.Kind.Message }.map { it.state }); assertEquals(listOf(true, true, true, false), rows.filter { it.kind == Row.Kind.Message }.map { it.here })
    }

    @Test fun `an answer says what it answers`() {
        fun quote(quotes: Map<Long, Message?>, own: String? = null) = one(Message(id = 5, message = "x", reply_to_msg_id = 3, reply_quote = own), Around(1, direct = false, people = people, quotes = quotes, today = today)).quote!!.let { it.name to it.text }
        assertEquals("Sara" to "hello there", quote(mapOf(3L to Message(id = 3, from_id = 2, message = "hello\n there")))); assertEquals("you" to "photo", quote(mapOf(3L to Message(id = 3, from_id = 1, media = MessageMedia(photo = MessagePhoto())))))
        // Gone, and still asked for.
        assertEquals("deleted_message" to " ", quote(mapOf(3L to null))); assertEquals(" " to " ", quote(emptyMap())); assertEquals("Sara" to "only this", quote(mapOf(3L to Message(id = 3, from_id = 2, message = "all of it, and only this")), "only this"))
    }

    @Test fun `the same emoji of several people is counted`() {
        val all = MessageReactions(listOf(Reaction(emoji = "👍", user_id = 1), Reaction(emoji = "🔥", user_id = 2), Reaction(emoji = "👍", user_id = 2)))
        val shown = one(Message(id = 5, message = "x", reactions = all), Around(1, direct = false, people = people + (1L to User(id = 1, first_name = "Me")), today = today)).reactions
        assertEquals(listOf(Triple("👍", 2, true), Triple("🔥", 1, false)), shown.map { Triple(it.emoji, it.count, it.mine) }); assertEquals(listOf(2, 1), shown.map { it.faces.size })
    }

    @Test fun `media is shown, or named`() {
        val photo = Photo(id = 1, sizes = listOf(PhotoSize(type = "b", w = 100, h = 50, cdn_url = "https://a/s"), PhotoSize(type = "f", w = 800, h = 400, cdn_url = "https://a/l")))
        val seen = one(Message(id = 1, media = MessageMedia(photo = MessagePhoto(photo)))); assertEquals(800 to 400, seen.pictures.single().let { it.width to it.height }); assertTrue(seen.pieces.isEmpty())
        val file = one(Message(id = 1, message = "see", media = MessageMedia(document = MessageDocument(Document(file_name = "plan.pdf", size = 2_400_000, cdn_url = "https://a/f"))))); assertEquals(listOf(Attached("plan.pdf", "2400000 bytes", 1)), file.files); assertEquals("see", file.pieces.single().text)
        assertEquals("unknown_content", one(Message(id = 1)).pieces.single().text); assertEquals("👋", one(Message(id = 1, media = MessageMedia(nudge = MessageNudge()))).pieces.single().text)
    }

    @Test fun `a thread begins with what it is about`() {
        val rows = rows(listOf(by(1, 2)), true, Around(1, direct = false, people = people, about = Message(id = 77, from_id = 3, message = "the question", date = at(9), out_ = false), today = today))
        assertEquals(listOf("1", null, null, "the question"), rows.map { it.pieces.firstOrNull()?.text }); assertEquals(0, rows.last().id); assertEquals("replies_begin", rows[2].time)
    }

    @Test fun `what a thread is about leads back to where it was written`() {
        val rows = rows(listOf(by(1, 2)), true, Around(1, direct = false, people = people, about = Message(id = 77, chat_id = 20, from_id = 3, message = "the question", date = at(9), out_ = false), today = today))
        assertEquals(20L, rows.last().replies?.chat); assertEquals("show_in_chat", rows.last().replies?.text)
    }

    @Test fun `acks say whose they are`() {
        val names = people + (1L to User(id = 1, first_name = "Robin")) + (4L to User(id = 4, first_name = "Mia"))
        fun acks(vararg who: Long, id: Long = 7) = rows(listOf(Line(id, acked(Message(id = id, from_id = 2, message = "ship it?", date = at(10)), *who))), around = Around(1, direct = false, people = names, today = today)).single { it.kind == Row.Kind.Message }.acks
        assertNull(acks()); acks(3)!!.let { assertEquals("acked_by Kenji", it.text); assertEquals("ack", it.act); assertFalse(it.mine); assertEquals(1, it.faces.size) }
        acks(3, 1)!!.let { assertEquals("acked_by Kenji, you", it.text); assertEquals("unack", it.act); assertTrue(it.mine); assertEquals(2, it.count) }
        // More than three are a number, and so are those of whom nobody knows more than that.
        acks(3, 1, 2, 4)!!.let { assertEquals("acked_by Kenji, you, 2 others", it.text); assertEquals(4, it.count); assertEquals(0, it.faces.size) }; acks(3, 99)!!.let { assertEquals(2, it.count); assertEquals(0, it.faces.size) }
    }

    @Test fun `questions have a button, wherever they are, until they are answered`() {
        fun row(closed: Boolean): Row { val (text, blocks) = Written().text("First").part("Details") { form("one", "How?", "Go", closed) { add(BlockFormField(field_id = "a", label = it("Which?"), text = BlockFormText())) } }.whole(); return one(Message(id = 5, message = text, block_content = blocks)) }
        val press = row(closed = false).buttons.single().single(); assertEquals(Rows.FORM + "one", press.id); assertEquals("form_answer", press.text); assertEquals(Press.Look.Main, press.look); assertEquals(emptyList(), row(closed = true).buttons)
    }

    private fun photo(id: Long, group: Long? = 7, text: String? = null, who: Long = 2, date: Long = at(10), change: Message.() -> Message = { this }) = by(id, who, date) { copy(message = text, grouped_id = group, media = MessageMedia(photo = MessagePhoto(Photo(id = id, sizes = listOf(PhotoSize(type = "f", w = 800, h = 600, cdn_url = "https://a/$id")))))).change() }

    @Test fun `photos that were sent together are one row`() {
        val row = rows(listOf(photo(4), photo(3, text = "from the train"), photo(2))).single { it.kind == Row.Kind.Message }
        assertEquals(listOf(2L, 3, 4), row.ids); assertEquals(3L, row.id); assertEquals(2L, row.key); assertEquals(listOf(2L, 3, 4), row.pictures.map { it.key }); assertEquals("from the train", row.pieces.single().text); assertEquals(listOf(2L, 3, 4), row.keys())
        fun count(vararg lines: Line, read: Long? = null) = rows(lines.toList(), around = Around(1, direct = false, read = read, today = today)).count { it.kind == Row.Kind.Message }
        // Not those of others, of another time, of another group, or more than ten.
        assertEquals(2, count(photo(3), photo(2, group = 8))); assertEquals(2, count(photo(3), photo(2, group = null))); assertEquals(2, count(photo(3, group = 0), photo(2, group = 0))); assertEquals(2, count(photo(3), photo(2, who = 3))); assertEquals(2, count(photo(3), photo(2, date = at(23, 59, 1)))); assertEquals(2, count(*Array(12) { photo(20L - it) }))
        // A line says where the new ones begin, also in the middle of them.
        assertEquals(2, count(photo(4), photo(3), photo(2), read = 2)); assertEquals(1, count(photo(4), photo(3), photo(2), read = 1))
        // One of them didn't go out: it is as if none did.
        val sent = photo(3, who = 1); assertEquals(Row.State.Failed, rows(listOf(Line(9, photo(4, who = 1).message.copy(id = 0), Sending.Failed), sent)).first().state)
    }

    @Test fun `a forwarded message says whose it was`() {
        fun first(from: Long) = one(by(5, 2) { copy(fwd_from = MessageFwdHeader(from_id = from)) }.message, Around(1, direct = false, people = people, today = today)).pieces.map { it.text }
        assertEquals(listOf("forwarded_from Kenji Ito", "5"), first(3)); assertEquals(listOf("forwarded", "5"), first(99))
    }

    @Test fun `a link has its page under it`() {
        fun card(page: UrlPreview) = one(Message(id = 1, message = "x", attachments = MessageAttachments(listOf(MessageAttachment(id = 1, url_preview = page))))).cards.single()
        val shown = card(UrlPreview(url = "https://a.b/c", site_name = "A", title = " The\n title ", description = "About it", photo = Photo(id = 1, sizes = listOf(PhotoSize(type = "f", w = 800, h = 400, cdn_url = "https://a/l")))))
        assertEquals(listOf("https://a.b/c", "The title", "A • About it"), listOf(shown.link, shown.title, shown.under)); assertFalse(shown.large); assertEquals(800, shown.picture?.width)
        assertNull(card(UrlPreview(url = "intent://x", title = "x")).link); assertTrue(card(UrlPreview(url = "https://v", title = "x", media_type = UrlPreview.MediaType.MEDIA_TYPE_VIDEO)).large)
    }

    @Test fun `only buttons that can be pressed are there`() {
        fun action(id: String, text: String, does: Boolean = true) = MessageAction(action_id = id, text = text, callback = if (does) MessageActionCallback() else null, style = if (id == "a") MessageAction.Style.STYLE_PRIMARY else MessageAction.Style.STYLE_DEFAULT)
        val row = one(Message(id = 1, message = "x", actions = MessageActions(listOf(MessageActionRow(listOf(action("a", "Yes"), action("", "No name"), action("c", " "), action("d", "From the future", false))), MessageActionRow(listOf(action("", "")))))))
        assertEquals(listOf(listOf(Press("a", "Yes", look = Press.Look.Main))), row.buttons)
    }

    @Test fun `what stands for something in the app isn't a web page`() {
        fun link(text: String, entity: MessageEntity) = one(Message(message = text, entities = MessageEntities(listOf(entity.copy(offset = 0, length = text.length.toLong()))))).pieces.single().marks.single().link
        assertEquals("person:4", link("@sara", MessageEntity(type = MessageEntity.Type.TYPE_MENTION, mention = MessageEntity.MessageEntityMention(4)))); assertEquals("copy:+1 234", link("+1 234", MessageEntity(type = MessageEntity.Type.TYPE_PHONE_NUMBER))); assertEquals("say:/new ", link("/new", MessageEntity(type = MessageEntity.Type.TYPE_BOT_COMMAND)))
        // Nobody else can write one of those.
        for (mine in listOf("person:4", "chat:4", "say:hello", "copy:x")) assertNull(link("here", MessageEntity(type = MessageEntity.Type.TYPE_TEXT_URL, text_url = MessageEntity.MessageEntityTextUrl(mine))))
    }

    @Test fun `a message that didn't change is not made again`() {
        val made = Rows(words); val lines = listOf(by(2, 2), by(1, 2)); fun pieces(lines: List<Line>) = made.of(Lines(lines, 1, more = false), Around(1, direct = false, today = today)).map { it.pieces }
        val first = pieces(lines); val then = pieces(listOf(by(3, 2)) + lines); assertSame(first[0], then[1]); assertSame(first[1], then[2])
        assertEquals("new", pieces(listOf(by(2, 2) { copy(message = "new") }, lines[1]))[0].single().text)
    }
}
