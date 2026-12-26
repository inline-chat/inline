package chat.inline.core

import androidx.room3.Room
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Store
import chat.inline.core.engine.Bucket
import chat.inline.core.engine.Step
import chat.inline.core.engine.buckets
import chat.inline.fixtures.person
import chat.inline.protocol.*
import com.squareup.wire.WireField
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class StoreTest {
    private val peer = Peer(chat = PeerChat(TEAM))
    private fun chat(seq: Int, last: Long?) = Chat(id = TEAM, title = "Team at $seq", peer_id = peer, seq = seq, last_msg_id = last)
    private fun new(seq: Int?, id: Long, text: String = "$id") = Update(seq = seq, new_message = UpdateNewMessage(Message(id = id, from_id = BOB, chat_id = TEAM, peer_id = peer, message = text)))
    private fun step(vararg updates: Update, beside: UpdateSidecars? = null) = Step(Bucket.Chat(TEAM), updates.first().seq!! - 1L, updates.last().seq!!.toLong(), updates.toList(), beside, whole = beside != null)
    private var accountSeq = 0L
    /** Changes of the account, which has numbers of its own. */
    private fun account(vararg updates: Update) = Step(Bucket.Account, accountSeq, accountSeq + updates.size, updates.map { it.copy(seq = (++accountSeq).toInt()) })
    private fun deleted(seq: Int, vararg ids: Long) = Update(seq = seq, delete_messages = UpdateDeleteMessages(ids.toList(), peer))
    private fun dialog(unread: Int, read: Long? = null) = Dialog(peer = peer, chat_id = TEAM, unread_count = unread, read_max_id = read)
    private fun history(vararg ids: Long) = ids.map { new(null, it).new_message!!.message!! }
    private fun page(chat: Chat, unread: Int, vararg messages: Message) = GetChatsResult(listOf(Dialog(peer = peer, chat_id = TEAM, unread_count = unread)), listOf(chat), messages = messages.toList())

    private fun store(body: suspend Store.() -> Unit) = runTest {
        val database = InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), StandardTestDispatcher(testScheduler))
        try { Store(database).run { replaceAccount(person(1, "You"), listOf(page(chat(0, null), 0)), 0, 100); body() } } finally { database.close() }
    }
    private suspend fun Store.shown() = lines(TEAM, 50).first().lines
    private suspend fun Store.unread() = list().first().single().dialog.unread_count

    @Test fun `a repeated change counts once`() = store {
        store(listOf(step(new(1, 1)))); store(listOf(step(new(1, 1)))); store(listOf(step(new(1, 1), new(2, 2))))
        assertEquals(2, unread()); assertEquals(2, positions().buckets[Bucket.Chat(TEAM)])
        store(listOf(step(new(1, 1, "old")))); assertEquals("1", shown().last().message.message); assertEquals(2, positions().buckets[Bucket.Chat(TEAM)])
    }

    @Test fun `an older chat list does not undo a chat that was read further`() = store {
        store(listOf(step(new(1, 1), new(2, 2), new(3, 3))))
        replaceAccount(person(1, "You"), listOf(page(chat(1, 1), 1, new(1, 1).new_message!!.message!!)), 0, 200)
        assertEquals(3, positions().buckets[Bucket.Chat(TEAM)]); assertEquals(listOf(3L, 2, 1), shown().map { it.message.id }); assertEquals(3, unread())
    }

    @Test fun `a sent message keeps its key when it comes back later than its number`() = store {
        enqueue(TEAM, 1, 77, SendMessageInput(message = "x", random_id = 77))
        store(listOf(name(1, 77))); assertEquals(listOf(77L), shown().map { it.key })
        store(listOf(step(new(1, 1, "x")))); assertEquals(listOf(77L to 1L), shown().map { it.key to it.message.id })
        store(listOf(step(new(1, 1), Update(seq = 2, edit_message = UpdateEditMessage(new(null, 1, "y").new_message!!.message))))); assertEquals(listOf(77L to "y"), shown().map { it.key to it.message.message })
    }

    private fun name(message: Long, random: Long) = Step(null, 0, 0, listOf(Update(update_message_id = UpdateMessageId(message, random))))

    @Test fun `messages the list no longer has are gone`() = store {
        store(listOf(step(new(1, 1), new(2, 2), new(3, 3))))
        replaceAccount(person(1, "You"), listOf(page(chat(4, 2), 2, *history(2).toTypedArray())), 0, 200); assertEquals(listOf(2L), shown().map { it.message.id })
        replaceAccount(person(1, "You"), listOf(page(chat(5, null), 0)), 0, 300); assertEquals(emptyList(), shown()); assertTrue(lines(TEAM, 50).first().complete)
    }

    @Test fun `an older chat list brings no deleted message back`() = store {
        store(listOf(step(new(1, 1), new(2, 2)))); store(listOf(step(deleted(3, 2))))
        replaceAccount(person(1, "You"), listOf(page(chat(2, 2), 2, *history(2).toTypedArray())), 0, 200)
        assertEquals(listOf(1L), shown().map { it.message.id }); assertEquals(1, unread())
    }

    @Test fun `a pushed edit says nothing about reactions, one that was asked for does`() = store {
        store(listOf(step(new(1, 1)), Step(null, 0, 0, listOf(Update(update_reaction = UpdateReaction(Reaction("+", BOB, 1, TEAM)))))))
        fun edit(seq: Int) = Update(seq = seq, edit_message = UpdateEditMessage(history(1).single().copy(message = "v$seq", rev = seq.toLong())))
        store(listOf(step(edit(2)))); assertEquals("v2" to 1, shown().single().message.let { it.message to it.reactions?.reactions?.size })
        store(listOf(step(edit(3), beside = UpdateSidecars()))); assertEquals("v3" to null, shown().single().message.let { it.message to it.reactions?.reactions?.size })
    }

    @Test fun `unread messages are counted once, whoever counts them`() = store {
        // The server opens the chat with the message counted, and sends the message after it.
        store(listOf(account(Update(chat_open = UpdateChatOpen(chat(1, 1), dialog(1)))))); store(listOf(step(new(1, 1)))); assertEquals(1, unread())
        // Read on another device in the middle, while more came.
        store(listOf(step(new(2, 2), new(3, 3), new(4, 4)))); store(listOf(account(Update(update_read_max_id = UpdateReadMaxId(peer, 3, 0))))); assertEquals(1, unread())
        // Said again later, and older.
        store(listOf(account(Update(chat_open = UpdateChatOpen(chat(1, 1), dialog(1))), Update(update_read_max_id = UpdateReadMaxId(peer, 1, 0))))); assertEquals(1, unread())
        store(listOf(step(deleted(5, 4)))); assertEquals(0, unread())
        store(listOf(step(new(6, 5), new(7, 6)))); store(listOf(step(Update(seq = 8, clear_chat_history = UpdateClearChatHistory(peer_id = peer))))); assertEquals(0, unread()); assertEquals(emptyList(), shown())
    }

    @Test fun `what comes beside a page has its messages counted already`() = store {
        store(listOf(step(new(1, 1), new(2, 2), beside = UpdateSidecars(chats = listOf(chat(3, 3)), dialogs = listOf(dialog(3)))))); assertEquals(3, unread())
        store(listOf(step(new(3, 3)))); assertEquals(3, unread()); store(listOf(step(new(4, 4)))); assertEquals(4, unread())
    }

    @Test fun `reading takes the mark away`() = store {
        store(listOf(step(new(1, 1)), account(Update(mark_as_unread = UpdateMarkAsUnread(peer, true)), Update(update_read_max_id = UpdateReadMaxId(peer, 1, 0))))); assertEquals(false, list().first().single().dialog.unread_mark)
        store(listOf(account(Update(mark_as_unread = UpdateMarkAsUnread(peer, true))))); assertEquals(true, list().first().single().dialog.unread_mark)
    }

    @Test fun `a page asked for before the chat went does not bring it back`() = store {
        store(listOf(step(new(1, 1)), account(Update(user_removed_from_chat = UpdateUserRemovedFromChat(TEAM)))))
        val stored = store(listOf(step(new(2, 2), beside = UpdateSidecars(chats = listOf(chat(2, 2)), dialogs = listOf(dialog(2))))))
        assertEquals(mapOf<Bucket, Long?>(Bucket.Chat(TEAM) to null), stored.elsewhere); assertEquals(emptyList(), list().first()); assertNull(chat(TEAM).first())
    }

    @Test fun `a chat whose only stored message went has to be read again`() = store {
        replaceAccount(person(1, "You"), listOf(page(chat(5, 5), 0, *history(5).toTypedArray())), 0, 200)
        assertEquals(setOf<Bucket>(Bucket.Chat(TEAM)), store(listOf(step(deleted(6, 5)))).unclear); assertEquals(listOf(Bucket.Chat(TEAM)), positions().unclear)
    }

    @Test fun `a short copy of someone brings the new name and leaves the rest`() = store {
        fun beside(user: User) = Step(null, 0, 0, listOf(Update(updated_user = UpdateUpdatedUser(user))))
        store(listOf(beside(User(id = BOB, first_name = "Bob", bio = "Hello")))); store(listOf(beside(User(id = BOB, first_name = "Robert", username = "rob", min = true)), beside(User(id = BOB, min = true))))
        val now = users(setOf(BOB)).getValue(BOB); assertEquals(listOf("Robert", "rob", "Hello", null), listOf(now.first_name, now.username, now.bio, now.min))
    }

    @Test fun `moving a chat to a folder brings it back into the list`() = store {
        store(listOf(step(new(1, 1)), account(Update(dialog_archived = UpdateDialogArchived(peer, true))))); assertEquals(emptyList(), list().first())
        store(listOf(account(Update(dialog_folder = UpdateDialogFolder(dialogs = listOf(dialog(0).copy(pinned = true))))))); assertEquals(1, list().first().single().dialog.unread_count)
    }

    @Test fun `a quiet line stays out of the chat list`() = store {
        val quiet = Update(seq = 2, new_message = UpdateNewMessage(history(2).single().copy(service_message = MessageService())))
        store(listOf(step(new(1, 1), quiet))); assertEquals(1L, list().first().single().newest?.id); assertEquals(1, unread()); assertEquals(listOf(2L, 1), shown().map { it.message.id })
        assertEquals(emptySet(), store(listOf(step(deleted(3, 1)))).gone); assertNull(list().first().single().newest)
    }

    @Test fun `the screen shows a message once while it moves from sending to sent`() = runTest {
        val database = InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), StandardTestDispatcher(testScheduler)); val store = Store(database); val seen = ArrayList<List<Long>>()
        store.replaceAccount(person(1, "You"), listOf(page(chat(0, null), 0)), 0, 100)
        val watching = launch { store.lines(TEAM, 50).collect { seen += it.lines.map { line -> line.key } } }
        for (yields in 0..40) {
            val key = 1000L + yields; val id = yields + 1L; store.enqueue(TEAM, 1, key, SendMessageInput(message = "x", random_id = key))
            launch { store.store(listOf(name(id, key))); store.store(listOf(step(new(id.toInt(), id)))) }; repeat(yields) { kotlinx.coroutines.yield() }; testScheduler.advanceUntilIdle()
        }
        watching.cancel(); store.close()
        assertEquals(emptyList(), seen.filter { it.size != it.toSet().size }); assertEquals((1..41).toList(), seen.map { it.size }.distinct())
    }

    /** A new kind of update has to be placed: in the stream it is numbered in, or here among those without a number. */
    @Test fun `every update has a place`() {
        val without = setOf(
            "update_message_id", "update_compose_action", "update_user_status", "update_reaction", "delete_reaction", "new_message_notification", "bot_presence",
            "compose_suggestion",
            "chat_has_new_updates", "space_has_new_updates", "user_has_new_updates",
        )
        val kinds = Update::class.java.declaredFields.filter { it.getAnnotation(WireField::class.java)?.oneofName == "update" }
        val source = java.io.File("src/main/kotlin/chat/inline/core/engine/Sync.kt").readText().substringAfter("internal fun Update.buckets(")
        val placed = kinds.map { it.name }.filter { Regex("\\b$it\\b").containsMatchIn(source) }.toSet()
        assertEquals(emptySet(), kinds.map { it.name }.toSet() - placed - without, "not placed"); assertEquals(emptySet(), placed intersect without)
        assertEquals(listOf(Bucket.Chat(TEAM)), new(1, 1).buckets { null })
        assertEquals(listOf(Bucket.Chat(TEAM)), Update(delete_messages = UpdateDeleteMessages(listOf(1), Peer(user = PeerUser(BOB)))).buckets { TEAM.takeIf { _ -> it == BOB } })
    }
}
