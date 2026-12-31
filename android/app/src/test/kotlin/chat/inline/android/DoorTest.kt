package chat.inline.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class DoorTest {
    private val token = "iv1_" + "aB3_-".repeat(8) + "xyz"

    @Test fun `links of the website`() {
        assertEquals(Door.Chat(123), Door.of("https://inline.chat/c/123")); assertEquals(Door.Chat(123), Door.of("HTTPS://Inline.Chat/c/123/?from=mail#top")); assertEquals(Door.Chat(9), Door.of("http://inline.chat/c/9"))
        assertEquals(Door.Public("town-hall"), Door.of("https://inline.chat/s/town-hall")); assertEquals(Door.Public("town"), Door.of("https://inline.chat/s/@town")); assertEquals(Door.Public("town"), Door.of("https://inline.chat/s/%40town"))
        assertEquals(Door.Invited(token), Door.of("https://inline.chat/invite/$token"))
    }

    @Test fun `links of the apps`() {
        assertEquals(Door.Chat(5), Door.of("inline://chat/5")); assertEquals(Door.Chat(5), Door.of("in://thread/5/")); assertEquals(Door.Chat(5, 77), Door.of("in://chat/5/message/77")); assertEquals(Door.Person(8), Door.of("inline://user/8"))
        assertEquals(Door.Public("town"), Door.of("in://join/public/town")); assertEquals(Door.Invited(token), Door.of("in://join/invite/$token"))
    }

    @Test fun `what isn't written as ours are leads nowhere`() {
        for (link in listOf(
            "https://inline.chat", "https://inline.chat/", "https://inline.chat/docs", "https://inline.chat/c/", "https://inline.chat/c/0", "https://inline.chat/c/-5", "https://inline.chat/c/05", "https://inline.chat/c/9223372036854775808", "https://inline.chat/c/1/2", "https://inline.chat/c/٣",
            "https://inline.chat.evil.com/c/1", "https://evil.com/c/1", "https://evil.com/https://inline.chat/c/1", "https://inline.chat@evil.com/c/1", "https://user@inline.chat/c/1", "https://inline.chat:444/c/1", "javascript:alert(1)", "inline-chat:5",
            "https://inline.chat/s/a", "https://inline.chat/s/-town", "https://inline.chat/s/to wn", "https://inline.chat/s/" + "a".repeat(65), "https://inline.chat/invite/iv1_short", "https://inline.chat/invite/$token" + "x",
            "in://chat/5/message/", "in://chat/5/message/x", "in://chat/5/other/7", "in://chat/5/message/7/8", "in://user/5/6", "in://join/town", "in://join/other/town", "in://settings/1", "in://chat/5\nhttps://inline.chat/c/1",
        )) assertNull(Door.of(link), link)
    }
}
