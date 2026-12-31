package chat.inline.android

import chat.inline.android.Talks.Ring
import chat.inline.core.Push
import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** What a notification says, and when the phone rings for it. */
class TalksTest {
    private var now = 1_000_000L; private val talks = Talks { now }
    private fun said(message: Long, chat: Long = 1, title: String? = null, silent: Boolean = false, urgent: Boolean = false) = talks.said(Push.Said(chat, message, 2, "Bob", null, title, null, "m$message", silent, urgent, emptyList()), now)
    private fun shown(chat: Long = 1) = talks[chat]?.words?.map { it.text }

    @Test fun `each message once, in their order, and not more than fit`() {
        assertEquals(Ring.Aloud, said(5)); assertNull(said(5)); now += 6_000; assertEquals(Ring.Aloud, said(7)); said(6); assertEquals(listOf("m5", "m6", "m7"), shown())
        for (id in 8L..60) said(id); assertEquals(Talks.WORDS, shown()!!.size); assertEquals("m60", shown()!!.last()); assertEquals(60L, talks[1]!!.newest)
        for (chat in 2L..40) said(1, chat); assertEquals(Talks.MOST, talks.all.size); assertNull(talks[1])
    }

    @Test fun `it rings only so often, and always for what is urgent`() {
        assertEquals(Ring.Aloud, said(1)); now += 1_000; assertEquals(Ring.Quietly, said(2)); assertEquals(Ring.Aloud, said(1, chat = 9)); assertEquals(Ring.Urgent, said(3, urgent = true)); now += 4_000; assertEquals(Ring.Quietly, said(4)); now += 1_000; assertEquals(Ring.Aloud, said(5))
        assertEquals(Ring.Aloud, said(1, chat = 3, title = "Team")); now += 6_000; assertEquals(Ring.Quietly, said(2, chat = 3, title = "Team")); now += 14_000; assertEquals(Ring.Aloud, said(3, chat = 3, title = "Team"))
        now += 60_000; assertEquals(Ring.Quietly, said(9, silent = true)); assertEquals(Ring.Aloud, said(10))
    }

    @Test fun `what was read or taken away goes, and doesn't come back late`() {
        said(1); said(2); said(3); assertTrue(talks.read(1, 2)); assertEquals(listOf("m3"), shown()); assertFalse(talks.read(1, 2)); assertTrue(talks.deleted(1, listOf(3L))); assertNull(talks[1])
        assertNull(said(2)); assertNull(said(3)); talks.read(8, 4); assertNull(said(4, chat = 8)); assertEquals(Ring.Aloud, said(5, chat = 8)); talks.deleted(8, listOf(6L)); assertNull(said(6, chat = 8))
    }

    @Test fun `with too many chats the oldest one is named, so that it is taken off the screen`() {
        for (chat in 1L..Talks.MOST) said(1, chat = chat); assertTrue(talks.dropped.isEmpty()); said(1, chat = 99); assertEquals(setOf(1L), talks.dropped.toSet()); assertNull(talks[1]); assertNotNull(talks[2])
    }

    @Test fun `the chat on screen says nothing`() {
        talks.looking = 1; assertNull(said(1)); assertEquals(Ring.Aloud, said(1, chat = 2)); talks.looking = null; assertNull(said(1), "it was seen"); assertEquals(Ring.Aloud, said(2))
    }

    @Test fun `whoever answers in it can go on there`() {
        said(1); talks.answered(1, "yes", 77); assertEquals(listOf("m1", "yes"), shown()); assertEquals(77, talks[1]!!.words.last().at, "a date, not how long the phone is on"); assertFalse(talks.read(1, 1)); assertEquals(listOf("m1", "yes"), shown())
        now += 6_000; said(2); assertEquals(listOf("m1", "yes", "m2"), shown()); talks.answered(1, "no", 77); assertEquals(listOf("m1", "yes", "m2", "no"), shown()); assertTrue(talks.forget(1)); assertNull(talks[1])
        // Read beyond it on another device: then it is over.
        said(3); talks.answered(1, "ok", 77); assertTrue(talks.read(1, 9)); assertNull(talks[1])
    }

    @Test fun `one that was wiped away begins anew, and those from before the app was ended go on`() {
        said(1); talks.put(talks[1]!!); talks.keepOnly(emptySet()); assertEquals(listOf("m1"), shown(), "Android didn't say yet that it is there"); now += 3_000; talks.keepOnly(emptySet()); said(2); assertEquals(listOf("m2"), shown())
        val old = Talks.Talk(4).apply { words += Talks.Word(7, 2, "Bob", "m7", now); newest = 7 }; talks.restore(old); assertNull(said(7, chat = 4)); said(8, chat = 4); assertEquals(listOf("m7", "m8"), shown(4))
    }

    @Test fun `what comes after an answer goes away when it is read elsewhere`() {
        said(1); talks.answered(1, "yes", 5); now += 6_000; said(2); said(3)
        assertFalse(talks.read(1, 1)); assertTrue(talks.read(1, 3)); assertNull(talks[1])
    }
    @Test fun `what was read in the app isn't told when its push comes late`() { talks.looking = 1; talks.looking = null; talks.read(1, 4); assertNull(said(4)); assertNotNull(said(5)) }
}
