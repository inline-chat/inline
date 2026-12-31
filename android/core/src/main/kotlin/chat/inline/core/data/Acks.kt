package chat.inline.core.data

import chat.inline.protocol.Message
import chat.inline.protocol.MessageAck
import chat.inline.protocol.MessageAcks
import com.squareup.wire.FieldEncoding
import com.squareup.wire.ProtoReader
import com.squareup.wire.ProtoWriter
import okio.Buffer
import okio.ByteString

/**
 * Who has seen to a message, and who took that back. The server says it beside its messages and not in them. Here it is kept
 * in the message's own bytes, under a number that no field of the server's has, so that both are always stored together.
 */
private const val ACKS = 1_000_001
/** There and 1: it came in an answer that doesn't say who has seen to it, so that has to be asked for. */
private const val UNSURE = 1_000_002

/** What the bytes of such a message have in them. */
internal val UNSURE_MARK: ByteArray = Buffer().also { ProtoWriter(it).run { writeTag(UNSURE, FieldEncoding.VARINT); writeVarint32(1) } }.readByteArray()

/** Null: nothing was said about it. */
private fun Message.said(): List<MessageAck>? {
    if (unknownFields.size == 0) return null
    var found: List<MessageAck>? = null; val reader = ProtoReader(Buffer().write(unknownFields))
    reader.forEachTag { if (it == ACKS) found = MessageAcks.ADAPTER.decode(reader).acks else reader.readUnknownField(it) }
    return found
}

/** Also those that were taken back: a change from before that must not bring them again. */
internal val Message.states: List<MessageAck> get() = said().orEmpty()

/** Those who have seen to it, the first one first. */
val Message.acks: List<MessageAck> get() = if (unknownFields.size == 0) emptyList() else states.filter { !it.cleared }.sortedBy { it.revision }

/** With exactly these. An empty list says that there are none, and null that nobody knows. */
internal fun Message.with(states: List<MessageAck>?, unsure: Boolean = false): Message {
    if (states == null && !unsure && unknownFields.size == 0) return this
    val out = Buffer(); val writer = ProtoWriter(out)
    if (unknownFields.size > 0) ProtoReader(Buffer().write(unknownFields)).let { reader ->
        // What a newer server says that this version doesn't know stays as it is.
        val rest = reader.forEachTag { when (it) { ACKS -> MessageAcks.ADAPTER.decode(reader); UNSURE -> reader.readVarint32(); else -> reader.readUnknownField(it) } }; out.write(rest)
    }
    if (states != null) { val own = MessageAcks(states).encode(); writer.writeTag(ACKS, FieldEncoding.LENGTH_DELIMITED); writer.writeVarint32(own.size); out.write(own) }
    if (unsure) out.write(UNSURE_MARK)
    return copy(unknownFields = if (out.size == 0L) ByteString.EMPTY else out.readByteString())
}

/** What is stored of [before] where the message itself is silent. */
internal fun Message.keeping(before: Message?): Message {
    val said = said()?.takeIf { !unsure }; val now = said ?: before?.said()
    return with(now?.ifEmpty { null }, unsure = said == null && (unsure || before?.unsure == true))
}

internal val Message.unsure: Boolean get() = unknownFields.size > 0 && unknownFields.indexOf(UNSURE_MARK) >= 0
internal fun Message.unsure(): Message = with(said(), unsure = true)

/** One more of them. Each person has one state for a message, and the later one holds. */
internal fun Message.with(ack: MessageAck): Message {
    val all = states; val at = all.indexOfFirst { it.user_id == ack.user_id }
    return if (at < 0) with(all + ack, unsure) else if (all[at].revision > ack.revision) this else with(all.toMutableList().also { it[at] = ack }, unsure)
}

/** A page of messages with what the server says beside them. [beside] is null when it says nothing, as an older one. */
internal fun List<Message>.with(beside: MessageAcks?): List<Message> {
    if (beside == null) return this
    val all = beside.acks.groupBy { it.message_id }
    return map { it.with(all[it.id].orEmpty()) }
}
