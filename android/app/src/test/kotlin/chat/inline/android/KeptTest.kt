package chat.inline.android

import kotlinx.coroutines.runBlocking
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

class KeptTest {
    private val waits = listOf(1L, 1L, 1L)

    @Test fun `what is out of reach for a moment is read a little later`() = runBlocking { var tries = 0; assertEquals("it", patiently(waits) { if (++tries < 4) throw IOException("not now") else "it" }); assertEquals(4, tries) }
    @Test fun `an answer is an answer, also that nothing is there`() = runBlocking { var tries = 0; assertEquals(null, patiently(waits) { tries++; null }); assertEquals(1, tries) }
    @Test fun `it doesn't try forever`() { var tries = 0; assertFailsWith<IOException> { runBlocking { patiently(waits) { tries++; throw IOException("$tries") } } }.let { assertEquals("4", it.message) } }
}
