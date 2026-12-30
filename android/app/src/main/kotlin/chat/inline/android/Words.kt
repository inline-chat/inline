package chat.inline.android

import android.content.Context
import android.text.BidiFormatter
import android.text.format.DateFormat
import android.text.format.Formatter
import chat.inline.protocol.Message
import chat.inline.protocol.MessageService
import chat.inline.protocol.User
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import java.time.Duration
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

/** Days and times as the phone writes them. [pattern] makes one out of the parts that it should have. */
class Times(private val locale: Locale, private val day24: Boolean, private val pattern: (String) -> String) {
    // Some languages have a sign for "in the afternoon" that Java's dates don't know.
    private fun of(parts: String) = pattern(parts).let { try { DateTimeFormatter.ofPattern(it, locale) } catch (_: IllegalArgumentException) { DateTimeFormatter.ofPattern(it.replace('B', 'a').replace('b', 'a'), locale) } }
    private val clock = of(if (day24) "Hm" else "hm"); private val weekday = of("EEE"); private val date = of("MMMd"); private val whole = of("yMMMd"); private val long = of("EEEEMMMd"); private val longer = of("yMMMMd"); private val month = of("LLLL"); private val year = of("y")
    override fun equals(other: Any?) = other is Times && other.locale == locale && other.day24 == day24
    override fun hashCode() = locale.hashCode()
    private fun at(seconds: Long): ZonedDateTime = Instant.ofEpochSecond(seconds).atZone(ZoneId.systemDefault())

    fun date(seconds: Long): LocalDate = at(seconds).toLocalDate()
    fun time(seconds: Long): String = clock.format(at(seconds))
    fun whole(seconds: Long): String = whole.format(at(seconds))
    /** As short as it is still clear, for lists. */
    fun short(seconds: Long, today: LocalDate): String {
        val at = at(seconds); val day = at.toLocalDate(); val ago = ChronoUnit.DAYS.between(day, today)
        return when { ago <= 0 -> clock; ago < 7 -> weekday; day.year == today.year -> date; else -> whole }.format(at)
    }
    /** Without a word for today and yesterday, which are the app's own. */
    fun day(day: LocalDate, today: LocalDate): String = (if (day.year == today.year) long else longer).format(day)
    /** What a part of a list is from: a day of this week, a month of this year, or a year. */
    fun part(day: LocalDate, today: LocalDate): String = when { ChronoUnit.DAYS.between(day, today) < 7 -> long; day.year == today.year -> month; else -> year }.format(day).replaceFirstChar { it.titlecase(locale) }

    companion object {
        /** Today, and the next day once that has begun. */
        val today: Flow<LocalDate> = flow { while (true) { val now = ZonedDateTime.now(); emit(now.toLocalDate()); delay(Duration.between(now, now.toLocalDate().plusDays(1).atStartOfDay(now.zone)).toMillis() + 500) } }
    }
}

/** What lists and messages say in the phone's language. */
class Words(val times: Times, val locale: Locale, private val say: (Int, Array<out Any>) -> String, private val many: (Int, Int) -> String, private val sized: (Long) -> String) {
    constructor(context: Context) : this(context.resources.configuration.locales[0], context)
    private constructor(locale: Locale, context: Context) : this(Times(locale, DateFormat.is24HourFormat(context)) { DateFormat.getBestDateTimePattern(locale, it) }, locale, { id, with ->
        // A name that is written the other way stays in one piece, with the words around it where they are.
        context.resources.getString(id, *Array(with.size) { i -> with[i].let { if (it is String) BidiFormatter.getInstance(locale).unicodeWrap(it) else it } })
    }, { id, count -> context.resources.getQuantityString(id, count, count) }, { Formatter.formatShortFileSize(context, it) })

    operator fun get(id: Int): String = say(id, emptyArray())
    fun with(id: Int, vararg with: Any): String = say(id, with)
    fun count(id: Int, count: Int): String = many(id, count)

    fun name(user: User?): String = user?.fullName()?.ifEmpty { null } ?: this[R.string.nobody]
    fun day(day: LocalDate, today: LocalDate): String = when (day) { today -> this[R.string.today]; today.minusDays(1) -> this[R.string.yesterday]; else -> times.day(day, today) }
    fun size(bytes: Int): String = sized(bytes.toLong()); fun size(bytes: Long): String = sized(bytes)
    fun length(seconds: Int): String = String.format(locale, "%d:%02d", seconds / 60, seconds % 60)

    /** A message in one line. */
    fun preview(message: Message): String = message.service_message?.let(::notice) ?: message.message?.takeIf { it.isNotBlank() }?.replace(Regex("\\s+"), " ")?.trim() ?: attached(message) ?: this[R.string.unknown_content]
    fun attached(message: Message): String? = message.media?.let {
        when { it.photo != null -> this[if (message.is_sticker == true) R.string.sticker else R.string.photo]; it.video != null -> this[R.string.video]; it.voice != null -> this[R.string.voice]; it.document != null -> it.document!!.document?.file_name?.ifBlank { null } ?: this[R.string.file]; it.nudge != null -> "👋"; else -> null }
    }
    /** What happened in the chat. Null for what someone said in a call, which is a message like others. */
    fun notice(event: MessageService): String? = when {
        event.thread_backlink != null -> event.thread_backlink!!.source_title?.trim()?.ifEmpty { null }?.let { with(R.string.linked_from, it) } ?: this[R.string.linked]
        event.pinned_message != null -> this[R.string.pinned_a_message]
        event.auto_delete != null -> event.auto_delete!!.period.let { if (it <= 0) this[R.string.auto_delete_off] else count(R.plurals.auto_delete, maxOf(1, it / 86_400)) }
        else -> null
    }
}

fun User.fullName(): String = listOfNotNull(first_name?.trim()?.ifEmpty { null }, last_name?.trim()?.ifEmpty { null }).joinToString(" ").ifEmpty { username?.trim() ?: "" }
