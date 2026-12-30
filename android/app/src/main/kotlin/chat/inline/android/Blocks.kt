package chat.inline.android

import chat.inline.protocol.Block
import chat.inline.protocol.BlockDecisionState
import chat.inline.protocol.BlockImage
import chat.inline.protocol.BlockList
import chat.inline.protocol.BlockReviewFinding
import chat.inline.protocol.BlockStatus
import chat.inline.protocol.BlockTable
import chat.inline.protocol.BlockText
import chat.inline.timeline.Cell
import chat.inline.timeline.Fold
import chat.inline.timeline.Mark
import chat.inline.timeline.Picture
import chat.inline.timeline.Piece

/**
 * What agents write: lists, code, tables, cards that open and close. Blocks name ranges of the message's text, counted the way
 * Kotlin counts. One that this version doesn't know stands there as the words it is about, and all others as they are. The
 * iPhone app does the same. [open]: which of the parts that can be closed someone opened or closed by hand.
 */
internal class Blocks(private val text: String, private val marks: List<Mark>, private val words: Words, private val whose: Whose, private val open: Map<Int, Boolean>) {
    /** Where a block stands. [lead] is for the first thing in it. */
    private class At(val depth: Int = 0, private var lead: String? = null, val quoted: Boolean = false) {
        fun take() = lead.also { lead = null }
        fun deeper() = At(depth + 1, null, quoted)
    }

    private val out = ArrayList<Piece>()
    /** Counts those that can be closed, also where they aren't shown, so that each keeps its number. */
    private var folds = 0

    /** Empty when nothing of it can be shown. */
    fun all(blocks: List<Block>): List<Piece> { add(blocks, At(), 0, text.length); return if (out.any { it.text.isNotBlank() || it.picture != null }) out else emptyList() }

    /** [from] and [to]: what of the text is theirs, for one that doesn't say so itself. */
    private fun add(blocks: List<Block>, at: At, from: Int, to: Int) {
        var before = from
        blocks.forEachIndexed { i, block ->
            val names = block.names(); val own = names?.let(::span); fun after() = (i + 1 until blocks.size).firstNotNullOfOrNull { k -> blocks[k].names()?.let(::span)?.first } ?: to
            if (names != null) { if (!add(block, at, before, ::after, blocks.getOrNull(i + 1)?.footer != null)) own?.let { plain(it.first, it.last + 1, at) } }
            // Several unknown ones in a row have one part of the text between them.
            else if (i == 0 || blocks[i - 1].names() != null) plain(before, after(), at)
            if (own != null) before = maxOf(before, own.last + 1)
        }
    }

    /** False for a kind that is shown as its words. */
    private fun add(block: Block, at: At, from: Int, to: () -> Int, ended: Boolean): Boolean {
        val body = if (at.quoted) Piece.Kind.Quote else Piece.Kind.Body
        block.paragraph?.let { put(it, body, at) }
        block.heading?.let { put(it.text, Piece.Kind.Title, at) }
        block.code?.let { put(it.text, Piece.Kind.Code, at) }
        block.footer?.let { put(it, Piece.Kind.Small, at) }
        block.math?.let { put(it, body, at) }
        block.separator?.let { out += Piece("", Piece.Kind.Rule, depth = at.depth) }
        block.quote?.let { add(it.children, At(at.depth, at.take(), quoted = true), from, to()) }
        block.list?.let { list(it, at, from, to()) }
        block.image?.let { image(it, at) }
        block.album?.let { all -> all.images.forEach { image(it, at) } }
        block.table?.let { table(it, at) }
        block.disclosure?.let { card ->
            if (fold(listOf(card.summary, card.meta), card.initially_open == true, at)) add(card.children, at.deeper(), end(from, card.summary, card.meta), to()) else folds += card.children.sumOf(::folds)
        }
        block.diff?.let { diff ->
            val lines = cut(diff.text)?.lines().orEmpty(); val counts = listOfNotNull(diff.additions?.takeIf { it > 0 }?.let { "+$it" to Mark.Kind.Added }, diff.deletions?.takeIf { it > 0 }?.let { "−$it" to Mark.Kind.Removed })
            val path = listOfNotNull(cut(diff.previous_path), cut(diff.path)).distinct().joinToString(" → "); var head = path; val own = counts.map { (count, kind) -> head += "  "; Mark(head.length, head.length + count.length, kind).also { head += count } }
            if (lines.isEmpty()) { if (head.isNotBlank()) out += Piece(head, Piece.Kind.Small, own, at.take(), at.depth); return true }
            val id = folds++; val shown = open[id] ?: (lines.size <= SHORT); out += Piece(head.ifBlank { words[R.string.file] }, Piece.Kind.Small, own, null, at.depth, Fold(id, shown))
            if (shown) {
                val some = lines.take(LONGEST); var start = 0; val changed = some.mapNotNull { line -> val here = start; start += line.length + 1; val kind = when { line.startsWith("+") && !line.startsWith("+++") -> Mark.Kind.Added; line.startsWith("-") && !line.startsWith("---") -> Mark.Kind.Removed; else -> null }; kind?.takeIf { line.isNotEmpty() }?.let { Mark(here, here + line.length, it) } }
                out += Piece(some.joinToString("\n"), Piece.Kind.Code, changed, null, at.depth); if (lines.size > LONGEST) out += Piece(words.count(R.plurals.more_lines, lines.size - LONGEST), Piece.Kind.Small, depth = at.depth)
            }
        }
        block.fields?.let { all -> for (field in all.fields) { val name = cut(field.label)?.trim().orEmpty(); val value = cut(field.value_).orEmpty(); if (name.isNotEmpty() || value.isNotBlank()) out += Piece(if (name.isEmpty()) value else "$name  $value", body, listOfNotNull(Mark(0, name.length, Mark.Kind.Bold).takeIf { name.isNotEmpty() }, Mark(name.length + if (name.isEmpty()) 0 else 2, name.length + value.length + if (name.isEmpty()) 0 else 2, Mark.Kind.Code).takeIf { field.monospace && value.isNotEmpty() }), at.take(), at.depth) } }
        block.steps?.let { all ->
            for (step in all.steps) {
                put(step.text, body, At(at.depth, when (step.status) { BlockStatus.BLOCK_STATUS_DONE -> "✓"; BlockStatus.BLOCK_STATUS_RUNNING, BlockStatus.BLOCK_STATUS_WAITING -> "●"; BlockStatus.BLOCK_STATUS_CANCELLED, BlockStatus.BLOCK_STATUS_FAILED -> "–"; else -> "○" }, at.quoted)); step.detail?.let { put(it, Piece.Kind.Small, at.deeper()) }
            }
        }
        block.callout?.let { callout -> val inside = At(at.depth, null, quoted = true); callout.title?.let { put(it, Piece.Kind.Quote, inside, bold = true) }; add(callout.children, inside, end(from, callout.title), to()) }
        block.meter?.let { meter -> val share = if (meter.max > 0) "${(meter.value_ / meter.max * 100).toInt().coerceIn(0, 100)}%" else null; listOfNotNull(cut(meter.label), share, cut(meter.meta)).filter { it.isNotBlank() }.let { if (it.isNotEmpty()) out += Piece(it.joinToString(" · "), body, lead = at.take(), depth = at.depth) } }
        block.plan_proposal?.let { plan -> if (!put(plan.title, Piece.Kind.Title, at)) out += Piece(words[R.string.plan], Piece.Kind.Title, lead = at.take(), depth = at.depth); add(plan.children, at, end(from, plan.title), to()); if (!ended) decided(plan.state, at) }
        block.approval?.let { ask ->
            put(ask.title, body, at, bold = true); put(ask.command, Piece.Kind.Code, at); put(ask.cwd, Piece.Kind.Small, at); put(ask.reason, body, at)
            add(ask.children, at, end(from, ask.title, ask.command, ask.cwd, ask.reason), to()); if (!ended) decided(ask.state, at)
        }
        block.review?.let { review ->
            put(review.title, Piece.Kind.Title, at); put(review.summary, body, at)
            for (found in review.findings) {
                put(found.title, body, At(at.depth, when (found.priority) { BlockReviewFinding.Priority.PRIORITY_P0 -> "P0"; BlockReviewFinding.Priority.PRIORITY_P1 -> "P1"; BlockReviewFinding.Priority.PRIORITY_P2 -> "P2"; BlockReviewFinding.Priority.PRIORITY_P3 -> "P3"; else -> "•" }, at.quoted), bold = true)
                cut(found.path)?.takeIf { it.isNotBlank() }?.let { out += Piece(if (found.start_line != null) "$it:${found.start_line}" else it, Piece.Kind.Small, depth = at.depth + 1) }; put(found.body, body, at.deeper())
            }
        }
        block.task_suggestion?.let { task -> put(task.title, body, at, bold = true); put(task.brief, body, at); if (!ended) decided(task.state, at) }
        block.next_step?.let { next -> put(next.recap, body, at); put(next.question, body, at, bold = true) }
        block.prompt_suggestions?.let { all -> for (prompt in all.prompts) cut(prompt.label)?.trim()?.takeIf { it.isNotEmpty() }?.let { out += Piece(it, body, listOf(Mark(0, it.length, Mark.Kind.Link, SAY + (prompt.text?.ifBlank { null } ?: it))), "•", at.depth) } }
        block.embed?.let { embed -> cut(embed.text)?.trim()?.takeIf { it.isNotEmpty() }?.let { out += Piece(it, body, listOfNotNull(embed.thread?.let { thread -> Mark(0, it.length, Mark.Kind.Link, "$CHAT${thread.chat_id}") }), at.take(), at.depth) } }
        block.form?.let { form ->
            put(form.title, body, at, bold = true)
            for (field in form.fields) {
                put(field.header_, Piece.Kind.Small, at); put(field.label, body, at, bold = true)
                if (!form.closed) { put(field.description, Piece.Kind.Small, at); field.select?.options?.forEach { option -> put(option.label, body, At(at.depth, "•", at.quoted)); put(option.description, Piece.Kind.Small, at.deeper()) }; continue }
                // It was answered, and what is in it now is the answer.
                val answer = Filling.first(field); val picked = answer?.selection?.option_ids.orEmpty(); field.select?.options?.filter { it.option_id in picked }?.forEach { put(it.label, body, At(at.depth, "✓", at.quoted)) }
                (answer?.text ?: answer?.toggle?.let { words[if (it) R.string.on else R.string.off] } ?: answer?.number?.let { Filling.show(it, words.locale) })?.let { out += Piece(it, body, depth = at.depth) }
            }
            if (form.closed) out += Piece(words[R.string.form_closed], Piece.Kind.Small, depth = at.depth)
        }
        return block.widget == null
    }

    private fun list(list: BlockList, at: At, from: Int, to: Int) {
        // A list in a list has no sign of its own.
        at.take(); var before = from
        list.items.forEachIndexed { i, item ->
            val lead = when { item.checked != null -> if (item.checked!!) "☑" else "☐"; list.kind == BlockList.Kind.KIND_ORDERED -> "${(list.start ?: 1) + i}."; else -> "•" }
            val own = item.children.mapNotNull { child -> child.names()?.let(::span) }; val first = item.children.firstOrNull()
            if (first == null) out += Piece("", lead = lead, depth = at.depth)
            else {
                val sign = At(at.depth, lead, at.quoted); if (first.list != null) add(item.children, sign.deeper(), before, to) else { add(listOf(first), sign, before, own.getOrNull(1)?.first ?: to); if (item.children.size > 1) add(item.children.drop(1), at.deeper(), own.firstOrNull()?.let { it.last + 1 } ?: before, to) }
            }
            own.lastOrNull()?.let { before = maxOf(before, it.last + 1) }
        }
    }

    private fun image(image: BlockImage, at: At) {
        val name = cut(image.alt)?.trim()?.ifEmpty { null }; val best = image.ready?.best()
        if (best != null) out += Piece(name.orEmpty(), Piece.Kind.Image, depth = at.depth, picture = Picture(Owned(image.ready!!, whose), best.w, best.h, name ?: words[R.string.photo]))
        else out += Piece(name ?: words[R.string.photo], Piece.Kind.Small, lead = at.take(), depth = at.depth)
    }

    private fun table(table: BlockTable, at: At) {
        val rows = table.rows.mapIndexed { _, row -> row.cells.mapIndexed { k, cell -> val (start, end) = range(cell); Cell(text.substring(start, end).trimEnd('\n'), own(start, end, false).filter { it.end <= text.substring(start, end).trimEnd('\n').length }, when (table.alignments.getOrNull(k)) { BlockTable.Alignment.ALIGNMENT_CENTER -> 0; BlockTable.Alignment.ALIGNMENT_RIGHT -> 1; else -> -1 }) } }.filter { it.isNotEmpty() }
        if (rows.isNotEmpty()) out += Piece(rows.joinToString("\n") { row -> row.joinToString("  ") { it.text } }, Piece.Kind.Table, depth = at.depth, table = rows)
    }

    /** One line that opens and closes what comes after it. Whether it is open. */
    private fun fold(names: List<BlockText?>, before: Boolean, at: At): Boolean {
        val id = folds++; val shown = open[id] ?: before; val (start, end) = range(names[0]); val more = cut(names[1])?.trim()?.ifEmpty { null }; val name = text.substring(start, end)
        out += Piece(listOfNotNull(name.ifBlank { words[R.string.details] }, more).joinToString("  "), Piece.Kind.Small, if (name.isBlank()) emptyList() else own(start, end, true), null, at.depth, Fold(id, shown)); return shown
    }
    /** How many there are in it that can be closed. */
    private fun folds(block: Block): Int = (if (block.disclosure != null || block.diff?.let { cut(it.text)?.isNotEmpty() } == true) 1 else 0) + block.children().sumOf(::folds)

    private fun decided(state: BlockDecisionState, at: At) {
        val word = when (state) { BlockDecisionState.BLOCK_DECISION_STATE_ACCEPTED -> R.string.approved; BlockDecisionState.BLOCK_DECISION_STATE_DECLINED -> R.string.declined; BlockDecisionState.BLOCK_DECISION_STATE_EXPIRED -> R.string.expired; BlockDecisionState.BLOCK_DECISION_STATE_SUPERSEDED -> R.string.superseded; else -> return }
        out += Piece(words[word], Piece.Kind.Small, depth = at.depth)
    }

    private fun plain(from: Int, to: Int, at: At) { var start = from; var end = to; while (start < end && text[start].isWhitespace()) start++; while (end > start && text[end - 1].isWhitespace()) end--; if (start < end) out += Piece(text.substring(start, end), if (at.quoted) Piece.Kind.Quote else Piece.Kind.Body, own(start, end, false), at.take(), at.depth) }

    private fun range(range: BlockText?): Pair<Int, Int> { val start = (range?.offset ?: 0).coerceIn(0, text.length.toLong()).toInt(); return start to (start + (range?.length ?: 0).coerceIn(0, text.length.toLong())).coerceIn(0, text.length.toLong()).toInt() }
    private fun cut(range: BlockText?): String? = range?.let { val (start, end) = range(it); text.substring(start, end) }
    /** The marks in a part of the text, counted from where it begins. In code nothing else is marked as code, or leads anywhere. */
    private fun own(start: Int, end: Int, code: Boolean): List<Mark> = marks.mapNotNull { mark -> mark.copy(start = maxOf(mark.start, start) - start, end = minOf(mark.end, end) - start).takeIf { it.start < it.end && !(code && (it.kind == Mark.Kind.Code || it.kind == Mark.Kind.Link)) } }
    /** False when there is nothing to show. */
    private fun put(range: BlockText?, kind: Piece.Kind, at: At, bold: Boolean = false): Boolean {
        if (range == null) return false
        val (start, end) = range(range); val lead = at.take(); if (lead == null && text.substring(start, end).isBlank()) return false
        out += Piece(text.substring(start, end), kind, own(start, end, kind == Piece.Kind.Code) + if (bold && start < end) listOf(Mark(0, end - start, Mark.Kind.Bold)) else emptyList(), lead, at.depth); return true
    }

    private fun span(names: List<BlockText?>): IntRange? { var from = Int.MAX_VALUE; var to = -1; for (name in names) { val (start, end) = range(name ?: continue); if (start < end) { from = minOf(from, start); to = maxOf(to, end) } }; return if (to < 0) null else from until to }
    private fun end(from: Int, vararg names: BlockText?): Int = span(names.toList())?.let { maxOf(from, it.last + 1) } ?: from

    /** Every range of the text that a block is about. Null for a kind that didn't exist when this was written. */
    private fun Block.names(): List<BlockText?>? = when {
        paragraph != null -> listOf(paragraph); heading != null -> listOf(heading!!.text); code != null -> listOf(code!!.text); footer != null -> listOf(footer); math != null -> listOf(math); separator != null -> emptyList()
        quote != null || list != null -> inside()
        image != null -> listOf(image!!.alt); album != null -> album!!.images.map { it.alt }; table != null -> table!!.rows.flatMap { it.cells }
        disclosure != null -> listOf(disclosure!!.summary, disclosure!!.meta) + inside(); callout != null -> listOf(callout!!.title) + inside(); plan_proposal != null -> listOf(plan_proposal!!.title) + inside()
        diff != null -> diff!!.let { listOf(it.path, it.previous_path, it.text) }; fields != null -> fields!!.fields.flatMap { listOf(it.label, it.value_) }; steps != null -> steps!!.steps.flatMap { listOf(it.text, it.detail) }; meter != null -> listOf(meter!!.label, meter!!.meta)
        form != null -> listOf(form!!.title) + form!!.fields.flatMap { field -> listOf(field.header_, field.label, field.description) + field.select?.options.orEmpty().flatMap { listOf(it.label, it.description, it.preview) } }
        widget != null -> listOf(widget!!.title) + widget!!.images.map { it.alt }; approval != null -> approval!!.let { listOf(it.title, it.command, it.cwd, it.reason) } + inside()
        review != null -> listOf(review!!.title, review!!.summary) + review!!.findings.flatMap { listOf(it.title, it.body, it.path) }; task_suggestion != null -> listOf(task_suggestion!!.title, task_suggestion!!.brief)
        next_step != null -> listOf(next_step!!.recap, next_step!!.question); prompt_suggestions != null -> prompt_suggestions!!.prompts.map { it.label }; embed != null -> listOf(embed!!.text)
        else -> null
    }
    private fun Block.inside() = children().flatMap { it.names().orEmpty() }

    private companion object { /** Lines of a changed file: how many are shown without asking, and at most. */ const val SHORT = 30; const val LONGEST = 300 }
}

// Where a tap goes that isn't on the web. Only this app makes them: what someone writes can't begin with one of these.
internal const val PERSON = "person:"; internal const val CHAT = "chat:"; internal const val THREAD = "thread:"; internal const val SAY = "say:"; internal const val COPY = "copy:"
