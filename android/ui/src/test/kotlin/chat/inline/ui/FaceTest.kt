package chat.inline.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

class FaceTest {
    private fun seed(first: String?, last: String?, username: String?, email: String? = null) = Face.person(first, last, username, email).seed

    @Test fun `a person has the same color here as in our other apps`() {
        assertEquals("Mia Torres", seed(" Mia ", "Torres", "mia")); assertEquals("mia", seed(null, " ", null, "mia@example.com")); assertEquals("mia Torres", seed(null, "Torres", "x", "mia@example.com"))
        assertEquals("mia", seed("", null, "@mia")); assertEquals("User", seed(null, null, null)); assertEquals("User Torres", seed(null, "Torres", "mia"))
        // The sum of its bytes: 65 and 66 are neighbors, and what isn't Latin counts byte by byte.
        assertEquals(Face.palette[65 % 12], Face.color("A")); assertEquals(Face.palette[66 % 12], Face.color("B")); assertEquals(Face.palette[(0xD8 + 0xB3) % 12], Face.color("س")); assertEquals(Face.palette[0], Face.color(""))
    }

    @Test fun `the sign is all of the first character`() {
        assertEquals("M", "mia".firstSign()); assertEquals("", "".firstSign()); assertEquals("🚀", "🚀 Launch".firstSign()); assertEquals("É", "e\u0301va".firstSign().let { java.text.Normalizer.normalize(it, java.text.Normalizer.Form.NFC) }); assertEquals("س", "سارا".firstSign())
        assertEquals("N", Face.space(" northwind").sign); assertEquals("🎨", Face.thread("🎨", "Design").sign); assertEquals("", Face.thread(" ", "Design").sign)
    }

    @Test fun `a photo is part of what a face is`() = assertNotEquals(Face.person("Mia", null, null, photo = "a"), Face.person("Mia", null, null, photo = "b"))
}
