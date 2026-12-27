package chat.inline.android

import java.lang.reflect.Modifier
import java.util.Locale

private fun names(of: Class<*>) = of.fields.filter { Modifier.isStatic(it.modifiers) && it.type == Int::class.java }.associate { it.getInt(null) to it.name }
private val single = names(R.string::class.java); private val counted = names(R.plurals::class.java)
private val patterns = mapOf("Hm" to "HH:mm", "hm" to "h:mm a", "EEE" to "EEE", "MMMd" to "MMM d", "yMMMd" to "MMM d, y", "EEEEMMMd" to "EEEE, MMM d", "yMMMMd" to "MMMM d, y", "LLLL" to "LLLL", "y" to "y")

/** Says what each text is called, so that a test doesn't depend on how it is put. */
val words = Words(Times(Locale.US, true) { patterns.getValue(it) }, Locale.US, { id, with -> (listOf(single[id]) + with).joinToString(" ") }, { id, count -> "$count ${counted[id]}" }, { "$it bytes" })
