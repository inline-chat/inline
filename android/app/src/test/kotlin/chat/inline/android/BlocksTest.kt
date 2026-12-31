package chat.inline.android

import chat.inline.protocol.Block
import chat.inline.protocol.BlockApproval
import chat.inline.protocol.BlockDecisionState
import chat.inline.protocol.BlockDiff
import chat.inline.protocol.BlockDisclosure
import chat.inline.protocol.BlockForm
import chat.inline.protocol.BlockFormField
import chat.inline.protocol.BlockFormNumber
import chat.inline.protocol.BlockFormOption
import chat.inline.protocol.BlockFormSelect
import chat.inline.protocol.BlockFormText
import chat.inline.protocol.BlockFormToggle
import chat.inline.protocol.BlockList
import chat.inline.protocol.BlockListItem
import chat.inline.protocol.BlockQuote
import chat.inline.protocol.BlockStatus
import chat.inline.protocol.BlockStep
import chat.inline.protocol.BlockSteps
import chat.inline.protocol.BlockTable
import chat.inline.protocol.BlockTableRow
import chat.inline.protocol.BlockText
import chat.inline.timeline.Mark
import chat.inline.timeline.Piece
import kotlin.random.Random
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Test

class BlocksTest {
    private val text = StringBuilder()
    private fun t(part: String) = BlockText(text.length.toLong(), part.length.toLong()).also { text.append(part).append('\n') }
    private fun p(part: String) = Block(paragraph = t(part))
    private fun pieces(vararg blocks: Block, open: Map<Int, Boolean> = emptyMap(), marks: List<Mark> = emptyList()) = Blocks(text.toString(), marks, words, Whose.Message(1, 1), open).all(blocks.toList())
    /** Each piece as one line: how deep it is, its sign, its words, and whether it is open. */
    private fun List<Piece>.say() = map { "  ".repeat(it.depth) + (it.lead?.plus(" ") ?: "") + it.text + when (it.fold?.open) { true -> " [open]"; false -> " [closed]"; null -> "" } }

    @Test fun `parts that are closed keep their number, whatever else is open`() {
        val inner = Block(disclosure = BlockDisclosure(summary = t("Ran a command"), children = listOf(p("ls -la")))); val outer = Block(disclosure = BlockDisclosure(summary = t("Worked for 48s"), children = listOf(p("First"), inner), initially_open = true)); val last = Block(disclosure = BlockDisclosure(summary = t("Sources"), children = listOf(p("a page"))))
        assertEquals(listOf("Worked for 48s [open]", "  First", "  Ran a command [closed]", "Sources [closed]", "Done"), pieces(outer, last, p("Done")).say())
        assertEquals(listOf(0, 1, 2), pieces(outer, last).mapNotNull { it.fold?.id }); assertEquals(listOf(0, 2), pieces(outer, last, open = mapOf(0 to false)).mapNotNull { it.fold?.id })
        assertEquals(listOf("Worked for 48s [closed]", "Sources [open]", "  a page"), pieces(outer, last, open = mapOf(0 to false, 2 to true)).say())
    }

    @Test fun `lists hold lists, tasks and more than one paragraph`() {
        fun item(vararg blocks: Block, checked: Boolean? = null) = BlockListItem(blocks.toList(), checked)
        val list = Block(list = BlockList(BlockList.Kind.KIND_ORDERED, 3, listOf(item(p("third"), p("and more")), item(p("fourth"), Block(list = BlockList(BlockList.Kind.KIND_UNORDERED, items = listOf(item(p("under it"))))))))); val tasks = Block(list = BlockList(BlockList.Kind.KIND_UNORDERED, items = listOf(item(p("done"), checked = true), item(p("to do"), checked = false))))
        assertEquals(listOf("3. third", "  and more", "4. fourth", "  • under it", "☑ done", "☐ to do"), pieces(list, tasks).say())
    }

    @Test fun `one that isn't known stands there as the words it is about`() {
        val a = p("before"); text.append("something new\n"); val b = p("after")
        assertEquals(listOf("before", "something new", "after"), pieces(a, Block(), Block(), b).say())
        text.clear(); text.append("all of it"); assertEquals(listOf("all of it"), pieces(Block()).say()); text.clear(); assertEquals(emptyList(), pieces(Block(), Block(paragraph = BlockText(0, 0))).say())
    }

    @Test fun `a change of a file shows what went and what came`() {
        val some = "@@ -1 +1 @@\n-old\n+new\n same"; val piece = pieces(Block(diff = BlockDiff(path = t("a/b.kt"), text = t(some), additions = 1, deletions = 1)))
        assertEquals(listOf("a/b.kt  +1  −1 [open]", some), piece.say()); assertEquals(listOf(Mark.Kind.Added, Mark.Kind.Removed), piece[0].marks.map { it.kind }); assertEquals(listOf("-old", "+new"), piece[1].marks.map { some.substring(it.start, it.end) })
        text.clear(); val long = Block(diff = BlockDiff(path = t("c"), text = t(List(400) { "+$it" }.joinToString("\n")))); assertEquals(listOf("c [closed]"), pieces(long).say()); assertEquals("100 more_lines", pieces(long, open = mapOf(0 to true)).last().text)
    }

    @Test fun `tables, steps, quotes and what someone decided`() {
        val table = Block(table = BlockTable(rows = listOf(BlockTableRow(listOf(t("Name"), t("Cost"))), BlockTableRow(listOf(t("a"), t("12")))), alignments = listOf(BlockTable.Alignment.ALIGNMENT_LEFT, BlockTable.Alignment.ALIGNMENT_RIGHT)))
        assertEquals(listOf(listOf("Name" to -1, "Cost" to 1), listOf("a" to -1, "12" to 1)), pieces(table).single().table.map { row -> row.map { it.text to it.side } })
        val steps = Block(steps = BlockSteps(listOf(BlockStep(text = t("one"), status = BlockStatus.BLOCK_STATUS_DONE), BlockStep(text = t("two"), status = BlockStatus.BLOCK_STATUS_RUNNING), BlockStep(text = t("three")))))
        assertEquals(listOf("✓ one", "● two", "○ three"), pieces(steps).say())
        assertEquals(listOf(Piece.Kind.Quote, Piece.Kind.Quote), pieces(Block(quote = BlockQuote(listOf(p("said"), p("so"))))).map { it.kind })
        assertEquals(listOf("May I?", "rm x", "approved"), pieces(Block(approval = BlockApproval(title = t("May I?"), command = t("rm x"), state = BlockDecisionState.BLOCK_DECISION_STATE_ACCEPTED))).say())
    }

    @Test fun `questions show what can be answered, and then what was`() {
        fun form(closed: Boolean): Block { text.clear(); return Block(form = BlockForm(form_id = "f", title = t("Before I start"), closed = closed, fields = listOf(
            BlockFormField(field_id = "a", header_ = t("Where"), label = t("Which phone?"), description = t("Pick one"), select = BlockFormSelect(listOf(BlockFormOption(option_id = "x", label = t("The slow one"), description = t("From the drawer")), BlockFormOption(option_id = "y", label = t("The new one"))), default_option_ids = listOf("y"))),
            BlockFormField(field_id = "b", label = t("Name"), text = BlockFormText(default_value = "Robin")), BlockFormField(field_id = "c", label = t("Password"), text = BlockFormText(BlockFormText.Kind.KIND_SECRET, default_value = "hunter2")),
            BlockFormField(field_id = "d", label = t("Draft"), toggle = BlockFormToggle(true)), BlockFormField(field_id = "e", label = t("Rounds"), number = BlockFormNumber(default_value = 2.5)),
        ))) }
        assertEquals(listOf("Before I start", "Where", "Which phone?", "Pick one", "• The slow one", "  From the drawer", "• The new one", "Name", "Password", "Draft", "Rounds"), pieces(form(false)).say())
        assertEquals(listOf("Before I start", "Where", "Which phone?", "✓ The new one", "Name", "Robin", "Password", "Draft", "on", "Rounds", "2.5", "form_closed"), pieces(form(true)).say())
    }

    @Test fun `whatever ranges a message has, nothing breaks and nothing lies outside`() {
        val chance = Random(3); val words = "Some words, سلام and 👩‍👩‍👧 more\nof them."; text.append(words)
        fun range() = BlockText(chance.nextLong(-5, 60), chance.nextLong(-5, 60))
        fun block(depth: Int): Block { fun some() = List(chance.nextInt(3)) { block(depth + 1) }
            return when (if (depth > 3) 0 else chance.nextInt(9)) {
            0 -> Block(paragraph = range()); 1 -> Block(quote = BlockQuote(some())); 2 -> Block(disclosure = BlockDisclosure(summary = range(), children = some(), initially_open = chance.nextBoolean())); 3 -> Block(list = BlockList(items = List(chance.nextInt(3)) { BlockListItem(some()) }))
            4 -> Block(diff = BlockDiff(path = range(), text = range())); 5 -> Block(table = BlockTable(rows = List(2) { BlockTableRow(List(chance.nextInt(3)) { range() }) })); 6 -> Block(steps = BlockSteps(listOf(BlockStep(text = range())))); 7 -> Block(); else -> Block(approval = BlockApproval(title = range(), children = some()))
        } }
        repeat(5_000) {
            val marks = List(3) { val a = chance.nextInt(words.length); Mark(a, chance.nextInt(a, words.length + 1), Mark.Kind.entries.random(chance)) }.filter { it.start < it.end }
            for (piece in pieces(block(0), block(0), marks = marks)) { assertTrue(piece.marks.all { it.start in 0 until it.end && it.end <= piece.text.length }, "$piece"); assertTrue(piece.table.flatten().all { cell -> cell.marks.all { it.end <= cell.text.length } }) }
        }
    }
}
