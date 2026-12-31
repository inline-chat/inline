package chat.inline.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import chat.inline.protocol.Block
import chat.inline.protocol.BlockForm
import chat.inline.protocol.BlockFormField
import chat.inline.protocol.BlockFormSelect
import chat.inline.protocol.BlockFormText
import chat.inline.protocol.BlockText
import chat.inline.protocol.Message
import chat.inline.protocol.MessageFormSelection
import chat.inline.protocol.MessageFormSubmission
import chat.inline.protocol.MessageFormValue
import chat.inline.ui.CardRow
import chat.inline.ui.Icon
import chat.inline.ui.Icons
import chat.inline.ui.Inline
import chat.inline.ui.MainButton
import chat.inline.ui.PlainField
import chat.inline.ui.Shapes
import chat.inline.ui.SwitchRow
import chat.inline.ui.Text
import chat.inline.ui.Type
import java.text.DecimalFormat
import java.text.DecimalFormatSymbols
import java.text.NumberFormat
import java.text.ParsePosition
import java.util.Locale

/** The blocks in a block. */
internal fun Block.children(): List<Block> = quote?.children ?: disclosure?.children ?: callout?.children ?: plan_proposal?.children ?: approval?.children ?: list?.items?.flatMap { it.children } ?: emptyList()

/** What a bot asks in a message, also deep inside of it. */
internal fun Message.forms(): List<BlockForm> = forms(block_content?.blocks.orEmpty(), 0)
private fun forms(blocks: List<Block>, depth: Int): List<BlockForm> = if (depth > 16) emptyList() else blocks.flatMap { block -> block.form?.let(::listOf) ?: forms(block.children(), depth + 1) }

/** The part of the text that is meant. */
internal fun BlockText?.of(text: String): String? { if (this == null) return null; val from = offset.coerceIn(0, text.length.toLong()).toInt(); return text.substring(from, (from + length.coerceIn(0, text.length.toLong())).coerceIn(from.toLong(), text.length.toLong()).toInt()).trim().ifEmpty { null } }

/** What a form asks. Where its words stand in the message doesn't matter: a bot can write something before them. */
internal fun BlockForm.asked(text: String): Any = listOf(form_id, title.of(text)) + fields.map { field -> listOf(
    field.copy(label = null, header_ = null, description = null, select = field.select?.let { all -> all.copy(options = all.options.map { it.copy(label = null, description = null, preview = null) }) }),
    listOf(field.label, field.header_, field.description).plus(field.select?.options.orEmpty().flatMap { listOf(it.label, it.description, it.preview) }).map { it.of(text) },
) }

/**
 * What someone has filled in of a form so far, by its fields. It is here as long as the app is, and is written
 * down nowhere: some of it can be secret. The bot can change the form meanwhile, so that comes with every question.
 */
@Stable internal class Filling {
    private val values = mutableStateMapOf<String, MessageFormValue>()
    /** Numbers as they are written, also while they are none yet. */
    private val written = mutableStateMapOf<String, String>()
    /** Why it can't be sent: the field, and what to say. */
    var wrong by mutableStateOf<Pair<String, Int>?>(null); private set

    fun value(field: BlockFormField): MessageFormValue? = values[field.field_id] ?: first(field)
    private fun set(field: BlockFormField, value: MessageFormValue) { values[field.field_id] = value; if (wrong?.first == field.field_id) wrong = null }

    fun number(field: BlockFormField, locale: Locale): String = written[field.field_id] ?: field.number?.default_value?.let { show(it, locale) }.orEmpty()
    fun number(field: BlockFormField, text: String) { written[field.field_id] = text; if (wrong?.first == field.field_id) wrong = null }
    /** The server takes one line where it asks for one. */
    fun text(field: BlockFormField, new: String) { val about = field.text ?: return; set(field, MessageFormValue(field.field_id, text = (if (about.kind == BlockFormText.Kind.KIND_SINGLE_LINE) new.replace(Regex("[\\r\\n]+"), " ") else new).take(minOf(about.max_length ?: LONGEST, LONGEST)))) }
    fun toggle(field: BlockFormField, on: Boolean) = set(field, MessageFormValue(field.field_id, toggle = on))
    /** A tap on one of several. The others go, unless there can be more than one: then they stay in the order they stand in. */
    fun pick(field: BlockFormField, id: String) {
        val select = field.select ?: return; val before = value(field)?.selection; val had = before?.option_ids.orEmpty()
        set(field, MessageFormValue(field.field_id, selection = if (!select.multiple) MessageFormSelection(listOf(id)) else MessageFormSelection(select.options.map { it.option_id }.filter { if (it == id) it !in had else it in had }, before?.other_text)))
    }
    /** An answer that isn't among them. */
    fun other(field: BlockFormField, text: String) {
        val select = field.select ?: return; val new = text.replace(Regex("[\\r\\n]+"), " ").take(LONGEST_OTHER); val had = value(field)?.selection?.option_ids.orEmpty()
        set(field, MessageFormValue(field.field_id, selection = MessageFormSelection(if (select.multiple || new.isBlank()) had else emptyList(), new.ifEmpty { null })))
    }

    /** All that is to be sent, or null, and then [wrong] says why. */
    fun all(form: BlockForm, locale: Locale): MessageFormSubmission? {
        wrong = null; val out = ArrayList<MessageFormValue>()
        fun no(field: BlockFormField, say: Int): MessageFormSubmission? { wrong = field.field_id to say; return null }
        for (field in form.fields) {
            val about = field.number
            if (about != null) {
                // What the bot wrote there goes back as it was. Shown, it can have fewer digits.
                val given = about.default_value; if (field.field_id !in written && given != null) { out += MessageFormValue(field.field_id, number = given); continue }
                val text = number(field, locale).trim(); if (text.isEmpty()) { if (field.required) return no(field, R.string.form_required); continue }
                val number = read(text, locale) ?: return no(field, R.string.form_number)
                if (about.integer && number % 1 != 0.0) return no(field, R.string.form_whole)
                if (number < (about.min ?: number) || number > (about.max ?: number)) return no(field, R.string.form_range)
                out += MessageFormValue(field.field_id, number = number); continue
            }
            // The bot can have taken away what was picked.
            val value = value(field)?.let { one -> one.selection?.let { picked -> val there = field.select?.options.orEmpty().mapTo(HashSet()) { it.option_id }; one.copy(selection = picked.copy(option_ids = picked.option_ids.filter { it in there }, other_text = picked.other_text?.trim()?.ifEmpty { null })) } ?: one }
            val empty = value == null || value.text?.isBlank() ?: value.selection?.let { it.option_ids.isEmpty() && it.other_text == null } ?: false
            if (empty) { if (field.required) return no(field, R.string.form_required) } else out += value
        }
        return MessageFormSubmission(out)
    }

    /** It was sent. What is secret is kept no longer than that. */
    fun sent(form: BlockForm) { for (field in form.fields) if (field.text?.kind == BlockFormText.Kind.KIND_SECRET) values -= field.field_id }

    companion object {
        /** What the server takes. */
        const val LONGEST = 16_384; const val LONGEST_OTHER = 1_024

        /** What the bot put in already. Of a closed form that is the answer. */
        fun first(field: BlockFormField): MessageFormValue? {
            val id = field.field_id
            field.select?.let { select -> val there = select.options.mapTo(HashSet()) { it.option_id }; return select.default_option_ids.filter { it in there }.let { if (select.multiple) it else it.take(1) }.ifEmpty { null }?.let { MessageFormValue(id, selection = MessageFormSelection(it)) } }
            field.text?.let { text -> return text.default_value?.takeIf { it.isNotEmpty() && text.kind != BlockFormText.Kind.KIND_SECRET }?.let { MessageFormValue(id, text = it) } }
            field.toggle?.let { return MessageFormValue(id, toggle = it.default_value) }
            return field.number?.default_value?.let { MessageFormValue(id, number = it) }
        }
        fun show(number: Double, locale: Locale): String = NumberFormat.getInstance(locale).apply { isGroupingUsed = false; maximumFractionDigits = 340 }.format(number)
        /** As people write numbers in their language. A point is taken as well, unless it stands between thousands there. */
        fun read(text: String, locale: Locale): Double? {
            val signs = DecimalFormatSymbols.getInstance(locale); val place = ParsePosition(0); val found = DecimalFormat("0.######", signs).apply { isGroupingUsed = false }.parse(text, place)
            return (if (found != null && place.index == text.length) found.toDouble() else if (signs.groupingSeparator != '.') text.toDoubleOrNull() else null)?.takeIf { it.isFinite() }
        }
    }
}

/** The questions of a bot, to be answered all at once. */
@Composable
internal fun FormSheet(message: Message, form: BlockForm, filling: Filling, /** It is on its way. */ busy: Boolean, /** The bot has it. */ sent: Boolean, onSend: (MessageFormSubmission) -> Unit, onClosed: () -> Unit) = Sheet(onClosed) { _ ->
    val words = LocalWords.current; val text = message.message.orEmpty(); val colors = Inline.colors
    // The bot can have changed the field since.
    val wrong = filling.wrong?.let { (id, say) -> form.fields.find { it.field_id == id }?.takeIf { say != R.string.form_range || it.number?.min != null || it.number?.max != null }?.let { it to say } }
    Text(form.title.of(text) ?: words[R.string.form_answer], Modifier.padding(horizontal = 20.dp).padding(bottom = 10.dp).semantics { heading() }, Type.title)
    Column(Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(bottom = 6.dp), Arrangement.spacedBy(20.dp)) {
        for (field in form.fields) Column(verticalArrangement = Arrangement.spacedBy(7.dp)) {
            Column(Modifier.padding(horizontal = 4.dp), Arrangement.spacedBy(2.dp)) {
                field.header_.of(text)?.let { Text(it, style = Type.tiny, color = colors.quiet) }
                // Of one that is on or off, it stands beside the switch.
                if (field.toggle == null) Text(field.label.of(text).orEmpty(), Modifier.semantics { heading() }, Type.name); field.description.of(text)?.let { Text(it, style = Type.small, color = colors.quiet) }
            }
            Column(Modifier.fillMaxWidth().clip(Shapes.card).background(colors.fill)) { Question(field, field.label.of(text).orEmpty(), text, filling, !busy && !sent, words) }
            wrong?.takeIf { it.first == field }?.let { (_, say) ->
                val about = field.number; val range = listOfNotNull(about?.min, about?.max).map { Filling.show(it, words.locale) }
                Text(if (say != R.string.form_range) words[say] else if (range.size == 2) words.with(R.string.form_range, range[0], range[1]) else words.with(if (about?.min != null) R.string.form_least else R.string.form_most, range[0]), Modifier.padding(horizontal = 4.dp), Type.small, colors.danger)
            }
        }
    }
    // A field further up can be the one that is wrong.
    wrong?.let { (field, _) -> field.label.of(text)?.let { Text(words.with(R.string.form_look_at, it), Modifier.padding(horizontal = 20.dp, vertical = 4.dp), Type.small, colors.danger, 1) } }
    MainButton(if (sent) words[R.string.form_sent] else form.submit_label?.trim()?.ifEmpty { null } ?: words[R.string.form_send], Modifier.padding(horizontal = 16.dp).padding(top = 8.dp, bottom = 14.dp), enabled = !sent, busy = busy) { filling.all(form, words.locale)?.let(onSend) }
}

@Composable
private fun ColumnScope.Question(field: BlockFormField, label: String, text: String, filling: Filling, enabled: Boolean, words: Words) {
    val select = field.select; val typed = field.text; val room = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp)
    when {
        select != null -> Choices(field, select, text, filling, enabled, words, room)
        typed != null -> {
            val secret = typed.kind == BlockFormText.Kind.KIND_SECRET; val long = typed.kind == BlockFormText.Kind.KIND_MULTILINE
            PlainField(filling.value(field)?.text.orEmpty(), { filling.text(field, it) }, typed.placeholder?.trim()?.ifEmpty { null } ?: words[R.string.form_your_answer], room, lines = if (long) 6 else 1, enabled = enabled, look = if (secret) PasswordVisualTransformation() else VisualTransformation.None, keyboard = if (secret) KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password) else KeyboardOptions(KeyboardCapitalization.Sentences))
        }
        field.toggle != null -> SwitchRow(label, filling.value(field)?.toggle == true, last = true, lines = Int.MAX_VALUE) { if (enabled) filling.toggle(field, it) }
        field.number != null -> PlainField(filling.number(field, words.locale), { filling.number(field, it.take(40)) }, words[R.string.form_your_number], room, enabled = enabled, keyboard = KeyboardOptions(keyboardType = if (field.number!!.integer && (field.number!!.min ?: -1.0) >= 0) KeyboardType.Number else KeyboardType.Text))
        else -> Text(words[R.string.unknown_setting], room, color = Inline.colors.quiet)
    }
}

@Composable
private fun ColumnScope.Choices(field: BlockFormField, select: BlockFormSelect, text: String, filling: Filling, enabled: Boolean, words: Words, modifier: Modifier) {
    val now = filling.value(field)?.selection; val picked = now?.option_ids.orEmpty()
    select.options.forEachIndexed { i, option ->
        val on = option.option_id in picked; val name = option.label.of(text).orEmpty()
        CardRow(if (option.recommended) words.with(R.string.form_recommended, name) else name, Modifier.semantics { selected = on }, under = option.description.of(text), last = i == select.options.size - 1 && !select.allow_other, enabled = enabled, lines = Int.MAX_VALUE, onTap = { filling.pick(field, option.option_id) }) { if (on) Icon(Icons.Check, null, size = 20.dp, color = Inline.colors.accent) }
        if (on) option.preview.of(text)?.let { Box(Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp).background(Inline.colors.card, Shapes.button).padding(12.dp)) { Text(it, style = Type.small.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Normal)) } }
    }
    if (select.allow_other) PlainField(now?.other_text.orEmpty(), { filling.other(field, it) }, words[R.string.form_other], modifier, enabled = enabled, keyboard = KeyboardOptions(KeyboardCapitalization.Sentences))
}
