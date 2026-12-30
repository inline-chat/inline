package chat.inline.android

import chat.inline.protocol.BlockForm
import chat.inline.protocol.BlockFormField
import chat.inline.protocol.BlockFormNumber
import chat.inline.protocol.BlockFormOption
import chat.inline.protocol.BlockFormSelect
import chat.inline.protocol.BlockFormText
import chat.inline.protocol.BlockFormToggle
import chat.inline.protocol.BlockText
import chat.inline.protocol.MessageFormSelection
import chat.inline.protocol.MessageFormValue
import java.util.Locale
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Test

/** The same rules as on the iPhone and on the server, which would turn away what doesn't follow them. */
class FormsTest {
    private fun options(vararg ids: String) = ids.map { BlockFormOption(option_id = it) }
    private fun form(vararg fields: BlockFormField) = BlockForm(form_id = "f", fields = fields.toList())
    private fun Filling.of(form: BlockForm, locale: Locale = Locale.US) = assertNotNull(all(form, locale)).values
    private fun Filling.no(form: BlockForm, field: String, why: Int, locale: Locale = Locale.US) { assertNull(all(form, locale)); assertEquals(field to why, wrong) }

    @Test fun `one of several, or something else`() {
        val field = BlockFormField(field_id = "a", required = true, select = BlockFormSelect(options("x", "y"), allow_other = true)); val form = form(field); val filling = Filling()
        filling.no(form, "a", R.string.form_required); filling.pick(field, "x"); assertNull(filling.wrong); filling.pick(field, "y"); assertEquals(listOf(MessageFormValue("a", selection = MessageFormSelection(listOf("y")))), filling.of(form))
        filling.other(field, "  a third\none "); assertEquals(MessageFormSelection(emptyList(), "a third one"), filling.of(form).single().selection); filling.pick(field, "x"); assertEquals(MessageFormSelection(listOf("x")), filling.of(form).single().selection)
        // Emptied again, nothing is answered.
        filling.other(field, "z"); filling.other(field, " "); filling.no(form, "a", R.string.form_required)
    }

    @Test fun `more than one, in the order they stand in`() {
        val field = BlockFormField(field_id = "a", select = BlockFormSelect(options("x", "y", "z"), multiple = true, default_option_ids = listOf("z", "gone"), allow_other = true)); val filling = Filling()
        assertEquals(listOf("z"), filling.of(form(field)).single().selection?.option_ids); filling.pick(field, "x"); filling.other(field, "more"); assertEquals(MessageFormSelection(listOf("x", "z"), "more"), filling.of(form(field)).single().selection)
        filling.pick(field, "z"); filling.pick(field, "x"); filling.other(field, ""); assertEquals(emptyList(), filling.of(form(field)))
        // The bot took one away that was picked.
        filling.pick(field, "x"); filling.pick(field, "y"); assertEquals(listOf("y"), filling.of(form(field.copy(select = field.select!!.copy(options = options("y", "z"))))).single().selection?.option_ids)
    }

    @Test fun `text, and what is secret`() {
        val line = BlockFormField(field_id = "a", required = true, text = BlockFormText(max_length = 5)); val secret = BlockFormField(field_id = "b", text = BlockFormText(BlockFormText.Kind.KIND_SECRET, default_value = "no")); val many = BlockFormField(field_id = "c", text = BlockFormText(BlockFormText.Kind.KIND_MULTILINE, default_value = "one\ntwo"))
        val form = form(line, secret, many); val filling = Filling(); filling.text(line, " "); filling.no(form, "a", R.string.form_required)
        filling.text(line, "a\nbcdefg"); assertEquals(listOf(MessageFormValue("a", text = "a bcd"), MessageFormValue("c", text = "one\ntwo")), filling.of(form))
        filling.text(secret, "hunter2"); assertEquals("hunter2", filling.of(form)[1].text); filling.sent(form); assertNull(filling.value(secret)); assertEquals("a bcd", filling.value(line)?.text)
    }

    @Test fun `numbers as people write them, and only those that may be`() {
        val field = BlockFormField(field_id = "a", required = true, number = BlockFormNumber(min = 1.0, max = 10.0, integer = true)); val form = form(field); val filling = Filling()
        filling.no(form, "a", R.string.form_required); for ((text, why) in listOf("many" to R.string.form_number, "3 or 4" to R.string.form_number, "2.5" to R.string.form_whole, "0" to R.string.form_range, "11" to R.string.form_range, "NaN" to R.string.form_number, "1e999" to R.string.form_number)) { filling.number(field, text); filling.no(form, "a", why) }
        filling.number(field, " 7 "); assertEquals(7.0, filling.of(form).single().number)
        val half = field.copy(number = BlockFormNumber(default_value = 2.5)); val other = Filling(); assertEquals("2,5", other.number(half, Locale.GERMANY)); assertEquals(2.5, other.of(form(half), Locale.GERMANY).single().number)
        other.number(half, "3,25"); assertEquals(3.25, other.of(form(half), Locale.GERMANY).single().number); other.number(half, "1.000"); other.no(form(half), "a", R.string.form_number, Locale.GERMANY)
        val persian = Locale.forLanguageTag("fa-u-nu-arabext"); other.number(half, "۳"); assertEquals(3.0, other.of(form(half), persian).single().number); other.number(half, "3"); assertEquals(3.0, other.of(form(half), persian).single().number)
        other.number(half, ""); assertEquals(emptyList(), other.of(form(half.copy(required = false))))
    }

    @Test fun `what the bot wrote goes back as it was`() {
        val field = BlockFormField(field_id = "a", required = true, number = BlockFormNumber(default_value = 0.0000005, min = 0.0000005)); val filling = Filling()
        assertEquals(0.0000005, filling.of(form(field)).single().number); assertEquals("0.0000005", filling.number(field, Locale.US)); assertEquals("0.1", Filling.show(0.1, Locale.US)); assertEquals("1234.5", Filling.show(1234.5, Locale.US))
        filling.number(field, "0.0000001"); filling.no(form(field), "a", R.string.form_range)
    }

    @Test fun `a form asks the same wherever it stands, until its words change`() {
        fun text(from: Int, length: Int) = BlockText(from.toLong(), length.toLong())
        fun at(from: Int) = BlockForm(form_id = "f", title = text(from, 5), fields = listOf(BlockFormField(field_id = "a", label = text(from + 6, 3), select = BlockFormSelect(listOf(BlockFormOption("x", label = text(from + 10, 2)))))))
        val before = at(0).asked("Where Who is"); assertEquals(before, at(4).asked("Now Where Who is")); assertNotEquals(before, at(0).asked("Where Why is")); assertNotEquals(before, at(0).copy(fields = emptyList()).asked("Where Who is"))
        assertNotEquals(before, at(0).let { it.copy(fields = it.fields.map { one -> one.copy(required = true) }) }.asked("Where Who is"))
    }

    @Test fun `on or off is always an answer`() { val field = BlockFormField(field_id = "a", required = true, toggle = BlockFormToggle(true)); val filling = Filling(); assertEquals(listOf(MessageFormValue("a", toggle = true)), filling.of(form(field))); filling.toggle(field, false); assertEquals(listOf(MessageFormValue("a", toggle = false)), filling.of(form(field))); assertTrue(filling.wrong == null) }
}
