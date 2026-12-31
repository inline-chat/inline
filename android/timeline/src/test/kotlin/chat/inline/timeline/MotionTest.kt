package chat.inline.timeline

import org.junit.Test
import kotlin.math.abs
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class MotionTest {
    private fun Spring.go(seconds: Float, rate: Int) = repeat((seconds * rate).toInt()) { step(1f / rate) }

    @Test fun `a row arrives in under half a second, and never goes past its place`() {
        val spring = Spring().apply { push(200f) }; var before = spring.left
        repeat(60) { spring.step(1 / 120f); assertTrue(spring.left in 0f..before); before = spring.left }
        assertTrue(spring.resting); assertEquals(0f, spring.left)
    }

    @Test fun `it is as far on every phone, however many pictures that shows`() {
        val slow = Spring().apply { push(200f); go(0.1f, 60) }; val fast = Spring().apply { push(200f); go(0.1f, 120) }
        assertEquals(slow.left, fast.left, 0.01f)
    }

    @Test fun `a second push while it moves doesn't stop it`() {
        val spring = Spring().apply { push(100f); go(0.05f, 120) }
        val at = spring.left; spring.step(1 / 120f); val step = at - spring.left
        spring.push(100f); val then = spring.left; spring.step(1 / 120f)
        assertTrue(then - spring.left > step)
    }

    @Test fun `a row below one that grows stands at its lower edge all the way`() {
        val top = Spring().apply { push(150f) }; val grown = Spring().apply { push(50f) }; val below = Spring().apply { follow(top, grown) }
        repeat(20) { listOf(top, grown, below).forEach { it.step(1 / 120f) }; assertTrue(abs(top.left - grown.left - below.left) < 0.5f) }
    }

    @Test fun `an answer runs on between two edits, and is all there soon after the last one`() {
        val pace = Pace(10f, 10); var before = 0f
        repeat(10) { edit ->
            pace.grow(10 + (edit + 1) * 30)
            // An edit every half second.
            repeat(60) { pace.step(1 / 120f); assertTrue(pace.letters >= before); before = pace.letters }
        }
        assertFalse(pace.idle)
        repeat(120) { pace.step(1 / 120f) }
        assertTrue(pace.finished); assertEquals(310f, pace.letters)
        repeat(120) { pace.step(1 / 120f) }
        assertTrue(pace.idle)
    }
}
