package chat.inline.fixtures

import chat.inline.protocol.Block
import chat.inline.protocol.BlockCode
import chat.inline.protocol.BlockContent
import chat.inline.protocol.BlockHeading
import chat.inline.protocol.BlockList
import chat.inline.protocol.BlockListItem
import chat.inline.protocol.BlockText
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.random.Random

/** Text and the blocks over it, written one after the other. */
class Written {
    private val text = StringBuilder(); private val blocks = ArrayList<Block>()
    private fun range(part: String): BlockText { if (text.isNotEmpty()) text.append('\n'); return BlockText(text.length.toLong(), part.length.toLong()).also { text.append(part) } }
    fun title(part: String) = apply { blocks += Block(heading = BlockHeading(range(part), 2)) }
    fun text(part: String) = apply { blocks += Block(paragraph = range(part)) }
    fun code(part: String) = apply { blocks += Block(code = BlockCode(range(part), "kotlin")) }
    fun list(vararg parts: String) = apply { blocks += Block(list = BlockList(BlockList.Kind.KIND_ORDERED, 1, parts.map { BlockListItem(listOf(Block(paragraph = range(it)))) })) }
    fun whole() = text.toString() to BlockContent(blocks.toList())
}

/** An account for trying the app without signing in: a long chat, a short one, and an agent whose answers grow. Names are made up. */
fun madeUpAccount(): PretendServer {
    val server = PretendServer(); val now = System.currentTimeMillis() / 1000; val dice = Random(7)
    val sara = person(2, "Sara"); val daniel = person(3, "Daniel"); val niloofar = person(4, "Niloofar"); val kenji = person(5, "Kenji"); val agent = person(6, "Agent").copy(bot = true)
    listOf(sara, daniel, niloofar, kenji, agent).forEach(server::person)
    server.chat(10, "Launch"); server.chat(11, "Sara", with = sara); server.chat(12, "Agent", with = agent)

    val short = listOf(
        "Morning! Did the build go out last night?", "Yes, green on both. I'm watching crash reports now.", "به نظرم خیلی بهتر شده، فقط فاصله‌ی بالا کمی زیاد است", "了解です。こちらでも確認します 🙂",
        "Agreed, I'll take 8 off the top.", "Nice catch!", "Can someone look at the numbers before lunch?", "On it.",
        "Opening a chat no longer measures rows on the main thread, so the first frame is there at once, also on the slow phone from the drawer.",
    )
    val long = Written().title("What changed since yesterday").text("Found it. The list is measured again because the width changes by one pixel after the keyboard closes.")
        .code("fun widthFor(insets: Insets): Int {\n    val w = root.width - insets.left\n    return w - w % 2\n}").list("I rounded the width.", "I added a test.", "Opening is back to one pass.").whole()
    val people = listOf(1L, 2, 3, 4, 5)
    server.history(10, List(3_000) { if (dice.nextInt(12) == 0) Triple(6L, long.first, long.second) else Triple(people.random(dice), short.random(dice), null) }, now - 3_000 * 200, 200)
    server.history(11, listOf(Triple(2L, "Are you coming tonight?", null), Triple(1L, "Yes, at eight.", null)), now - 7_200, 60)
    server.history(12, listOf(Triple(6L, "Ask me something and I'll answer at length.", null)), now - 3_600, 1)

    val clock = Executors.newSingleThreadScheduledExecutor { Thread(it, "made-up server").apply { isDaemon = true } }
    server.onSent = { chat, _ -> if (chat == 12L) clock.schedule({ answer(server, clock) }, 600, TimeUnit.MILLISECONDS) }
    return server
}

/** Grows by a few letters ten times a second, as an agent's answer does. */
private fun answer(server: PretendServer, clock: java.util.concurrent.ScheduledExecutorService) {
    val parts = listOf(
        "Three things stand out:", "Opening a chat no longer measures rows on the main thread.", "Streaming answers only lay out the paragraph that is still growing, so long answers stay smooth.",
        "val row = drawing.measure(\n    message, width, before = row)\nrows[key] = row", "The list keeps its place when older messages load above it.", "Next I would test this on a cheap phone, because this computer hides slow code.",
    )
    fun upTo(count: Int): Pair<String, BlockContent> { var left = count; val out = Written(); for ((i, part) in parts.withIndex()) { if (left <= 0) break; part.take(left).let { if (i == 3) out.code(it) else out.text(it) }; left -= part.length }; return out.whole() }
    val all = parts.sumOf { it.length }; val first = upTo(7); val id = server.post(12, 6, first.first, first.second).id
    var at = 7; lateinit var step: () -> Unit
    step = { at += 7; val (text, blocks) = upTo(at); server.edit(12, id, text, blocks); if (at < all) clock.schedule(step, 100, TimeUnit.MILLISECONDS) }
    clock.schedule(step, 100, TimeUnit.MILLISECONDS)
}
