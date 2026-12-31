package chat.inline.android

import chat.inline.protocol.Message
import chat.inline.protocol.MessageEntities
import chat.inline.protocol.MessageEntity
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class FindingTest {
    @Test fun `what the server would refuse is left out of a search`() {
        assertEquals("a b", Looking.clean("  a   b ")); assertEquals("half a quote", Looking.clean("half \"a quote")); assertEquals("\"whole one\"", Looking.clean("\"whole one\""))
        assertEquals("star", Looking.clean("star*")); assertEquals("1 2 3 4 5 6 7 8", Looking.clean("1 2 3 4 5 6 7 8 9 10")); assertEquals("", Looking.clean("***"))
    }

    @Test fun `an address is told from a name`() {
        for (good in listOf("a@b.co", "first.last+tag@mail.example.com")) assertTrue(MAIL.matches(good), good)
        for (bad in listOf("a@b", "@someone", "a b@c.de", "a@b.c", "a@@b.co")) assertFalse(MAIL.matches(bad), bad)
    }

    @Test fun `emoji are found by the beginning of their words`() {
        val all = File("src/main/assets/emoji.txt").readLines().filter { it.isNotEmpty() }.map { val at = it.indexOf('\t'); Emoji.One(it.substring(0, at), it.substring(at + 1)) }
        assertTrue(all.size > 1_800); assertEquals(all.size, all.distinctBy { it.sign }.size, "each has its own key in the list")
        fun find(asked: String) = Emoji.find(asked, all).map { it.sign }
        assertTrue("🚀" in find("rock")); assertTrue("👍" in find("thumbs up")); assertTrue("❤️" in find("red heart")); assertTrue(find("qqqq").isEmpty())
        // The other colors of skin only when they are asked for, or there would be six of each.
        assertTrue("👋🏽" !in find("wave")); assertTrue("👋🏽" in find("wave skin")); assertEquals(all.size, find(" ").size)
    }

    @Test fun `links come in the order they stand, each once`() {
        val text = "see https://b.com/x, https://a.com and docs. Again https://a.com"
        val message = Message(id = 1, message = text, entities = MessageEntities(listOf(MessageEntity(type = MessageEntity.Type.TYPE_TEXT_URL, offset = text.indexOf("docs").toLong(), length = 4, text_url = MessageEntity.MessageEntityTextUrl("https://docs.com")))))
        assertEquals(listOf("https://b.com/x", "https://a.com", "https://docs.com"), message.links()); assertEquals(emptyList(), Message(id = 2, message = "mail me at a@b.co").links())
    }

    @Test fun `an address that only the computer of the agent knows isn't opened here`() {
        for (own in listOf("http://localhost:3000", "http://127.0.0.1:8080/x?token=1", "http://127.9.9.9", "https://[::1]:80/", "http://app.localhost/", "HTTP://LOCALHOST/", "http://0.0.0.0:5")) assertTrue(own(own), own)
        for (other in listOf("https://inline.chat", "https://localhost.example.com", "https://example.com/?to=http://localhost", "http://192.168.1.4:3000", "http://mac.tail1234.ts.net", "not an address", "https://a b")) assertFalse(own(other), other)
    }

    @Test fun `the keyboard comes once each time it is wanted`() {
        val writing = Writing("half"); assertFalse(writing.wants()); writing.reply(Message(id = 1, message = "a")); assertTrue(writing.wants()); assertFalse(writing.wants())
        assertTrue(writing.begun); assertEquals("half", writing.draft())
        // Someone who left while they changed a message finds what they had begun before.
        writing.edit(Message(id = 2, message = "sent")); assertEquals("sent", writing.text); writing.anew(); assertEquals("half", writing.text); assertEquals(null, writing.editing); assertFalse(writing.touched)
    }

    @Test fun `a crash says where it was, and nothing of what was in it`() {
        val said = Report.where(IllegalStateException("Sara wrote: the secret", java.io.IOException("/data/user/0/the secret")))
        assertFalse("secret" in said); assertTrue("java.lang.IllegalStateException" in said && "caused by java.io.IOException" in said && "FindingTest" in said)
        // Errors that name each other as the cause.
        val a = RuntimeException("a"); val b = RuntimeException("b", a); a.initCause(b); assertTrue(Report.where(a).length < 20_000)
    }
}
