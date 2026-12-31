package chat.inline.android

import chat.inline.android.Loads.Companion.most
import chat.inline.android.Loads.When
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class LoadsTest {
    @Test fun `less comes by itself the more it costs`() {
        for (kind in Thing.Kind.entries) for (chosen in When.entries) assertTrue(most(kind, chosen, free = true, home = true) >= most(kind, chosen, free = false, home = true) && most(kind, chosen, free = false, home = true) >= most(kind, chosen, free = false, home = false), "$kind $chosen")
    }
    @Test fun `a voice message comes on every network at home, and nothing does when someone says so`() {
        assertTrue(most(Thing.Kind.Voice, When.Free, free = false, home = true) > 0)
        for (kind in Thing.Kind.entries) assertEquals(0, most(kind, When.Never, free = true, home = true)); assertEquals(0, most(Thing.Kind.Video, When.Free, free = false, home = true)); assertEquals(0, most(Thing.Kind.Other, When.Always, free = false, home = false))
    }
}
