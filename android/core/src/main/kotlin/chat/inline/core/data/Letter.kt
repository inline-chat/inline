package chat.inline.core.data

import chat.inline.protocol.InputMedia
import chat.inline.protocol.InputPeer
import chat.inline.protocol.Message
import chat.inline.protocol.MessageFwdHeader
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.Photo
import chat.inline.protocol.SendMessageInput
import com.squareup.wire.FieldEncoding
import com.squareup.wire.ProtoReader
import com.squareup.wire.ProtoWriter
import okio.Buffer
import okio.ByteString

/**
 * A message of another chat that goes on to this one. [copy]: what it will look like here, with the ID that it has there.
 * [batch]: those that were picked at once go in one call, so that an album stays one. [after]: the newest message of this
 * chat when the server was first asked for it.
 */
internal class Onward(val from: InputPeer, val copy: Message, val batch: Long, val after: Long? = null)

/**
 * What is kept of a message on its way: [input], as the server gets it, and [file], what stands for its file on this phone
 * until the server's own copy comes. Of one that goes on from another chat it is [onward], and [input] only has its number.
 * All of it is the bytes of one row. Our own parts have numbers that no field of the server's has, and never leave the phone.
 */
internal class Letter(val input: SendMessageInput, val file: MessageMedia? = null, val onward: Onward? = null) {
    /** Nothing has to be brought to the server before it. */
    val ready get() = file == null || input.media != null

    fun with(media: InputMedia) = Letter(input.copy(media = media), file)

    fun bytes(): ByteArray {
        val out = Buffer().write(input.encode()); val writer = ProtoWriter(out)
        fun part(tag: Int, bytes: ByteArray) { writer.writeTag(tag, FieldEncoding.LENGTH_DELIMITED); writer.writeVarint32(bytes.size); out.write(bytes) }
        fun part(tag: Int, number: Long) { writer.writeTag(tag, FieldEncoding.VARINT); writer.writeVarint64(number) }
        file?.let { part(FILE, it.encode()) }
        onward?.run { part(FROM, from.encode()); part(COPY, copy.encode()); part(BATCH, batch); after?.let { part(AFTER, it) } }
        return out.readByteArray()
    }

    companion object {
        private const val FILE = 1_000_000
        private const val FROM = 1_000_001
        private const val COPY = 1_000_002
        private const val BATCH = 1_000_003
        private const val AFTER = 1_000_004

        fun of(bytes: ByteArray): Letter {
            val input = SendMessageInput.ADAPTER.decode(bytes); if (input.unknownFields.size == 0) return Letter(input)
            var file: MessageMedia? = null; var from: InputPeer? = null; var copy: Message? = null; var batch = 0L; var after: Long? = null; val reader = ProtoReader(Buffer().write(input.unknownFields))
            reader.forEachTag { when (it) { FILE -> file = MessageMedia.ADAPTER.decode(reader); FROM -> from = InputPeer.ADAPTER.decode(reader); COPY -> copy = Message.ADAPTER.decode(reader); BATCH -> batch = reader.readVarint64(); AFTER -> after = reader.readVarint64(); else -> reader.readUnknownField(it) } }
            return Letter(input.copy(unknownFields = ByteString.EMPTY), file, from?.let { peer -> copy?.let { Onward(peer, it, batch, after) } })
        }
    }
}

internal fun OutgoingRow.letter() = Letter.of(content)
internal fun OutgoingRow.with(letter: Letter) = OutgoingRow(random, place, chat, date, message, failed, letter.bytes())

/** As the chat shows it until the server's own comes. */
internal fun OutgoingRow.line(me: Long): Line {
    val letter = letter(); val input = letter.input
    val message = letter.onward?.copy?.copy(id = 0, from_id = me, chat_id = chat, out_ = true, date = date) ?: Message(id = 0, from_id = me, chat_id = chat, message = input.message, out_ = true, date = date, reply_to_msg_id = input.reply_to_msg_id, media = letter.file, entities = input.entities, grouped_id = input.grouped_id)
    return Line(random, message, if (failed) Sending.Failed else Sending.OnItsWay)
}

/** What a message is when it goes on to another chat: what it says and shows, and whose it was, but nothing that people did to it. [own]: one's own of a direct chat, of which nobody hears where it is from. As on the server. */
internal fun Message.onward(batch: Long, own: Boolean) = Message(
    id = id, message = message, entities = entities, media = media, attachments = attachments, block_content = block_content, is_sticker = is_sticker, has_link = has_link,
    // Not the album's own number: it can go to the chat that it is in.
    grouped_id = grouped_id?.let { (it xor batch) and Long.MAX_VALUE },
    fwd_from = fwd_from?.takeIf { it.from_id != 0L && it.from_message_id != 0L } ?: if (own) null else MessageFwdHeader(peer_id, from_id, id),
)

/** Which of [made] stands for which of [copies]. The server makes them in that order, and leaves out those that are deleted by now. [sure]: there is nothing else among them. */
internal fun pairs(copies: List<Message>, made: List<Message>, sure: Boolean): List<Pair<Int, Message>> {
    if (sure && copies.size == made.size) return made.withIndex().map { it.index to it.value }
    var next = 0
    return copies.mapIndexedNotNull { i, copy -> (next until made.size).find { copy.became(made[it]) }?.let { next = it + 1; i to made[it] } }
}
private fun Message.became(made: Message): Boolean {
    val from = fwd_from; val now = made.fwd_from
    // Each says where it is from, or neither does. Anything else is something that was written here.
    if (from == null || now == null) return from == null && now == null && message.orEmpty() == made.message.orEmpty() && media.about() == made.media.about()
    val one = from.from_peer_id?.chat?.chat_id; val other = now.from_peer_id?.chat?.chat_id
    return from.from_message_id == now.from_message_id && from.from_id == now.from_id && (one == null || other == null || one == other)
}
/** What stays the same of a file when the server copies it, since the copy has names of its own. */
private fun MessageMedia?.about(): List<Any?> {
    val video = this?.video?.video; val document = this?.document?.document; val voice = this?.voice?.voice
    // The smaller sizes of a photo can come later than the photo.
    val photo = (this?.photo?.photo ?: video?.photo)?.sizes?.maxByOrNull { it.w.toLong() * it.h }
    return listOf(photo?.w, photo?.h, photo?.size, video?.duration, video?.size, document?.file_name, document?.size, voice?.duration, voice?.size)
}
