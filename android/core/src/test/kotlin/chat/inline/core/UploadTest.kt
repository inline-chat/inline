package chat.inline.core

import chat.inline.core.data.Letter
import chat.inline.core.data.Sending
import chat.inline.protocol.Document
import chat.inline.protocol.InputMedia
import chat.inline.protocol.InputMediaPhoto
import chat.inline.protocol.MessageDocument
import chat.inline.protocol.MessageMedia
import chat.inline.protocol.MessagePhoto
import chat.inline.protocol.MessageVideo
import chat.inline.protocol.MessageVoice
import chat.inline.protocol.Method
import chat.inline.protocol.Photo
import chat.inline.protocol.PhotoSize
import chat.inline.protocol.RpcError
import chat.inline.protocol.SendMessageInput
import chat.inline.protocol.Video
import chat.inline.protocol.Voice
import java.io.File
import java.io.IOException
import java.nio.file.Files
import kotlin.random.Random
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import okio.ByteString.Companion.toByteString

class UploadTest {
    private fun some(size: Int) = Files.createTempFile("some", "").toFile().also { it.writeBytes(Random(size).nextBytes(size)) }
    private fun picture() = Photo(sizes = listOf(PhotoSize(type = "f", w = 40, h = 30)))
    private fun photo(size: Int = 1_000) = Parcel(some(size), MessageMedia(photo = MessagePhoto(picture())))
    private fun document(name: String, size: Int = 1_000) = Parcel(some(size), MessageMedia(document = MessageDocument(Document(file_name = name, mime_type = "application/pdf", size = size))))

    private suspend fun World.kinds() = lines(TEAM).lines.reversed().map { line -> line.message.media?.let { if (it.photo != null) "photo" else if (it.video != null) "video" else if (it.voice != null) "voice" else "file" } ?: line.message.message }

    @Test fun `A photo shows at once, and is one message with its words`() = world {
        start(); wait(); val parcel = photo(); val bytes = parcel.file.readBytes()
        away(); account.send(TEAM, "look", parcels = listOf(parcel))
        val line = lines(TEAM).lines.first(); val own = line.message.media!!.photo!!.photo!!.sizes.single().cdn_url!!
        assertEquals("look", line.message.message); assertEquals(Sending.OnItsWay, line.sending); assertContentEquals(bytes, account.outbox.file(own)!!.readBytes()); assertTrue(!parcel.file.exists())
        back(20)
        assertEquals(listOf(1L to "look"), server.messages(TEAM)); assertContentEquals(bytes, server.files.values.single())
        val there = lines(TEAM).lines.single(); assertNull(there.sending); assertEquals(line.key, there.key); assertEquals("INP1", there.message.media!!.photo!!.photo!!.sizes.single().file_unique_id)
        assertEquals("INP1", arrived.single().here.file_unique_id); assertEquals(emptyList(), folder.list()!!.toList()); assertEquals(emptyMap(), account.uploads.value)
    }

    @Test fun `On a full phone nothing is lost, and it can be sent once there is room`() = world {
        start(); wait(); val one = photo(); val two = Parcel(some(500), MessageMedia(video = MessageVideo(Video(w = 4, h = 3))), some(20)); val bytes = two.file.readBytes()
        assertFailsWith<IOException> { account.outbox.take(listOf(7L to one, 8L to two)) { throw IOException("full") } }
        assertTrue(one.file.exists() && two.file.exists() && two.first!!.exists()); assertContentEquals(bytes, two.file.readBytes()); assertEquals(emptyList(), folder.list()!!.toList())
        // One that can't be moved doesn't take the ones before it along.
        assertFailsWith<IOException> { account.outbox.take(listOf(7L to one, 8L to Parcel(File(folder, "nowhere"), two.media))) {} }; assertTrue(one.file.exists())
        account.send(TEAM, "", parcels = listOf(one, two)); wait(30); assertEquals(listOf("photo", "video"), kinds())
    }

    @Test fun `A big file goes on where it was after a new start`() = world {
        start(); wait(); val parcel = document("big.pdf", 5_000_000); val bytes = parcel.file.readBytes(); var pieces = 0
        server.refuse = { call -> if (call.saveUploadPart != null && ++pieces > 20) RpcError.Code.INTERNAL_ERROR else null }
        account.send(TEAM, "", parcels = listOf(parcel)); wait(); kill(); val before = pieces; server.refuse = { call -> if (call.saveUploadPart != null) pieces++; null }
        start(); wait(20)
        assertContentEquals(bytes, server.files.values.single()); assertEquals(listOf("file"), kinds()); assertTrue(before > 20); assertTrue(pieces - before < 25, "${pieces - before} more")
    }

    @Test fun `Lost answers don't make a second message or another file`() = world {
        start(); wait()
        for (method in listOf(Method.CREATE_UPLOAD, Method.SAVE_UPLOAD_PART, Method.FINISH_UPLOAD, Method.SEND_MESSAGE)) { server.loseAnswerTo = method; account.send(TEAM, "$method", parcels = listOf(photo(900_000 + method.value))); wait(60); assertNull(server.loseAnswerTo) }
        assertEquals(4, server.messages(TEAM).size); assertEquals(4, server.files.size); assertEquals(List(4) { "photo" }, kinds())
    }

    @Test fun `What is written after a photo waits for it, and other chats don't`() = world {
        server.chat(11, "Other"); start(); wait(); server.refuse = { if (it.createUpload != null) RpcError.Code.INTERNAL_ERROR else null }
        account.send(TEAM, "", parcels = listOf(photo())); account.send(TEAM, "after"); account.send(11, "elsewhere"); wait()
        assertEquals(emptyList(), server.messages(TEAM)); assertEquals(listOf(1L to "elsewhere"), server.messages(11))
        server.refuse = { null }; wait(60)
        assertEquals(listOf(1L to null, 2L to "after"), server.messages(TEAM)); assertEquals(listOf("photo", "after"), kinds())
    }

    @Test fun `A file the server won't have fails alone, and can be tried again`() = world {
        start(); wait(); server.wontHave = { true }
        account.send(TEAM, "bad", parcels = listOf(photo())); account.send(TEAM, "good"); wait(30)
        assertEquals(listOf(1L to "good"), server.messages(TEAM)); val line = lines(TEAM).lines.first(); assertEquals(Sending.Failed, line.sending); assertNotNull(line.message.media)
        server.wontHave = { false }; account.retry(line.key); wait(30)
        assertEquals(listOf(1L to "good", 2L to "bad"), server.messages(TEAM)); assertEquals(emptyList(), folder.list()!!.toList())
    }

    @Test fun `Photos sent together stay together, and the files come after them`() = world {
        start(); wait(); account.send(TEAM, "all", replyTo = null, parcels = listOf(photo(), document("a.pdf"), photo(2_000_000), photo())); account.send(TEAM, "end"); wait(60)
        val all = lines(TEAM).lines.reversed().map { it.message }; assertEquals(listOf("photo", "photo", "photo", "file", "end"), kinds())
        assertEquals("all", all[0].message); assertNull(all[1].message); assertEquals(1, all.take(3).map { it.grouped_id }.toSet().size); assertNotNull(all[0].grouped_id); assertNull(all[3].grouped_id); assertNull(all[4].grouped_id)
    }

    @Test fun `Thrown away on its way, it never arrives`() = world {
        start(); wait(); server.refuse = { if (it.saveUploadPart != null) RpcError.Code.RATE_LIMIT else null }
        account.send(TEAM, "no", parcels = listOf(photo(2_000_000))); wait(); assertEquals(1, account.uploads.value.size)
        account.discard(lines(TEAM).lines.single().key); server.refuse = { null }; wait(60)
        assertEquals(emptyList(), server.messages(TEAM)); assertEquals(emptyMap(), account.uploads.value); assertEquals(emptyList(), folder.list()!!.toList()); assertEquals(emptyList(), server.files.keys.toList())
    }

    @Test fun `A video has its first picture, a voice message its waves, and a file its name`() = world {
        start(); wait()
        account.send(TEAM, "", parcels = listOf(Parcel(some(3_000), MessageMedia(video = MessageVideo(Video(w = 64, h = 36, duration = 5, photo = picture(), has_audio = true))), first = some(500))))
        account.send(TEAM, "", parcels = listOf(Parcel(some(2_000), MessageMedia(voice = MessageVoice(Voice(duration = 3, mime_type = "audio/mp4", waveform = byteArrayOf(1, 9).toByteString()))))))
        account.send(TEAM, "", parcels = listOf(document("50% of/it.pdf"))); wait(30)
        val (video, voice, file) = lines(TEAM).lines.reversed().map { it.message.media!! }
        assertEquals(5, video.video!!.video!!.duration); assertEquals(500, server.files[video.video!!.video!!.photo!!.file_unique_id]!!.size); assertEquals(byteArrayOf(1, 9).toByteString(), voice.voice!!.voice!!.waveform); assertEquals("50% of_it.pdf", file.document!!.document!!.file_name)
    }

    @Test fun `A file that is gone fails, and the rest goes on`() = world {
        away(); start(); account.send(TEAM, "", parcels = listOf(photo())); account.send(TEAM, "text"); folder.listFiles()!!.forEach(File::delete); back(30)
        assertEquals(listOf(1L to "text"), server.messages(TEAM)); assertEquals(Sending.Failed, lines(TEAM).lines.first().sending)
    }

    @Test fun `What is on the phone about a file never leaves it`() {
        val input = SendMessageInput(message = "a", random_id = 5); val file = MessageMedia(photo = MessagePhoto(picture()))
        val back = Letter.of(Letter(input, file).bytes()); assertEquals(input, back.input); assertEquals(file, back.file); assertTrue(!back.ready)
        val sent = Letter.of(back.with(InputMedia(photo = InputMediaPhoto(7))).bytes()); assertTrue(sent.ready); assertEquals(input.copy(media = InputMedia(photo = InputMediaPhoto(7))), sent.input); assertEquals(0, sent.input.unknownFields.size)
        assertEquals(input, Letter.of(input.encode()).input)
    }
}
