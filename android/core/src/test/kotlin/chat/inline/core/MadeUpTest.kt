package chat.inline.core

import chat.inline.fixtures.madeUpAccount
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class MadeUpTest {
    @Test fun `the made-up account opens and its long chat can be read back`() = world {
        val made = madeUpAccount(); start(transport = made); wait()
        assertTrue(account.chats.first().map { it.chat.id }.containsAll(listOf(10L, 11, 12)))
        assertEquals(1, lines(10).lines.size); val watching = test.backgroundScope.launch { account.watch(10) }; wait(); assertEquals(50, lines(10, 100).lines.size)
        account.older(10, lines(10, 100)); assertEquals(100, lines(10, 100).lines.size); watching.cancel()
    }
}
