package chat.inline.core.data

import chat.inline.protocol.InputMedia
import chat.inline.protocol.Message
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.SendMessageInput
import com.squareup.wire.FieldEncoding
import com.squareup.wire.ProtoReader
import com.squareup.wire.ProtoWriter
import okio.Buffer
import okio.ByteString

/**
 * What is kept of a message on its way: [input], as the server gets it, and [file], what stands for its file on this phone
 * until the server's own copy comes. Both are the bytes of one row. The file's part has a number that no field of the
 * server's has, and it never leaves the phone.
 */
internal class Letter(val input: SendMessageInput, val file: MessageMedia? = null) {
    /** Nothing has to be brought to the server before it. */
    val ready get() = file == null || input.media != null

    fun with(media: InputMedia) = Letter(input.copy(media = media), file)

    fun bytes(): ByteArray {
        if (file == null) return input.encode()
        val out = Buffer().write(input.encode()); val own = file.encode()
        ProtoWriter(out).run { writeTag(FILE, FieldEncoding.LENGTH_DELIMITED); writeVarint32(own.size) }
        return out.write(own).readByteArray()
    }

    companion object {
        private const val FILE = 1_000_000

        fun of(bytes: ByteArray): Letter {
            val input = SendMessageInput.ADAPTER.decode(bytes); if (input.unknownFields.size == 0) return Letter(input)
            var file: MessageMedia? = null; val reader = ProtoReader(Buffer().write(input.unknownFields))
            reader.forEachTag { if (it == FILE) file = MessageMedia.ADAPTER.decode(reader) else reader.readUnknownField(it) }
            return Letter(input.copy(unknownFields = ByteString.EMPTY), file)
        }
    }
}

internal fun OutgoingRow.letter() = Letter.of(content)
internal fun OutgoingRow.with(letter: Letter) = OutgoingRow(random, place, chat, date, message, failed, letter.bytes())

/** As the chat shows it until the server's own comes. */
internal fun OutgoingRow.line(me: Long): Line {
    val letter = letter(); val input = letter.input
    val message = Message(id = 0, from_id = me, chat_id = chat, message = input.message, out_ = true, date = date, reply_to_msg_id = input.reply_to_msg_id, media = letter.file, entities = input.entities, grouped_id = input.grouped_id)
    return Line(random, message, if (failed) Sending.Failed else Sending.OnItsWay)
}
