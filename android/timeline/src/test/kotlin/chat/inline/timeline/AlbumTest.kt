package chat.inline.timeline

import kotlin.random.Random
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Test

class AlbumTest {
    private fun check(shapes: List<Float>, wide: Float = 780f, high: Float = 1000f): List<Box4> {
        val all = album(shapes, wide, high, 6f, 200f); val said = "$shapes: $all"
        assertEquals(shapes.size, all.size, said)
        for (box in all) assertTrue(box.wide > 0 && box.high > 0 && box.x >= -0.5f && box.y >= -0.5f && box.x + box.wide <= wide + 1.5f && box.y + box.high <= high + 1.5f, said)
        for (i in all.indices) for (k in 0 until i) { val a = all[i]; val b = all[k]; assertTrue(a.x >= b.x + b.wide + 2f || b.x >= a.x + a.wide + 2f || a.y >= b.y + b.high + 2f || b.y >= a.y + a.high + 2f, "$i and $k lie over each other, $said") }
        return all
    }

    @Test fun `one picture keeps its shape`() { val (box) = check(listOf(1.5f)); assertEquals(1.5f, box.wide / box.high, 0.01f); assertEquals(780f, box.wide); assertEquals(1000f, check(listOf(0.5f)).single().high) }
    @Test fun `two broad ones stand under each other and two others side by side`() { check(listOf(1.8f, 1.8f)).let { (a, b) -> assertTrue(b.y > a.y && a.x == b.x) }; check(listOf(0.7f, 0.7f)).let { (a, b) -> assertTrue(b.x > a.x && a.y == b.y) } }
    @Test fun `any shapes stand beside each other without lying over each other`() {
        val chance = Random(7)
        repeat(3_000) { check(List(1 + chance.nextInt(10)) { listOf(0.2f, 0.56f, 0.75f, 1f, 1.33f, 1.78f, 3f, 9f).random(chance) + chance.nextFloat() * 0.1f }) }
        // What a broken message can say about its size.
        check(listOf(Float.NaN, 0f, -1f)); assertEquals(emptyList(), album(emptyList(), 1f, 1f, 1f, 1f))
    }

    @Test fun `the bars of a voice message fill their height, and silence stays low`() {
        assertEquals(40, bars(List(96) { it / 95f }, 40).size); assertEquals(40, bars(listOf(0.2f, 0.9f), 40).size); assertEquals(1f, bars(List(96) { 0.3f + 0.4f * (it % 2) }, 96).max(), 0.001f)
        assertTrue(bars(List(96) { 0f }, 30).all { it == 0f }); assertTrue(bars(emptyList(), 30).all { it == 0f }); assertEquals(0, bars(listOf(1f), 0).size)
        assertTrue(bars(List(96) { 0.01f }, 30).all { it < 0.2f })
    }
}
