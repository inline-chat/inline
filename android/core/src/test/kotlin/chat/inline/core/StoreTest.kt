package chat.inline.core

import androidx.room3.Room
import chat.inline.core.data.InlineDatabase
import chat.inline.core.data.Letter
import chat.inline.core.data.Sending
import chat.inline.core.data.Store
import chat.inline.core.data.ruined
import chat.inline.core.engine.Bucket
import chat.inline.core.engine.Step
import chat.inline.core.engine.buckets
import chat.inline.fixtures.person
import chat.inline.protocol.*
import chat.inline.protocol.GetMessagesResult
import com.squareup.wire.WireField
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest

class StoreTest {
    private val peer = Peer(chat = PeerChat(TEAM))
    private fun chat(seq: Int, last: Long?) = Chat(id = TEAM, title = "Team at $seq", peer_id = peer, seq = seq, last_msg_id = last)
    private fun new(seq: Int?, id: Long, text: String = "$id") = Update(seq = seq, new_message = UpdateNewMessage(Message(id = id, from_id = BOB, chat_id = TEAM, peer_id = peer, message = text)))
    private fun step(vararg updates: Update, beside: UpdateSidecars? = null) = Step(Bucket.Chat(TEAM), updates.first().seq!! - 1L, updates.last().seq!!.toLong(), updates.toList(), beside, whole = beside != null)
    private var accountSeq = 0L
    /** Changes of the account, which has numbers of its own. */
    private fun account(vararg updates: Update) = Step(Bucket.Account, accountSeq, accountSeq + updates.size, updates.map { it.copy(seq = (++accountSeq).toInt()) })
    private fun deleted(seq: Int, vararg ids: Long) = Update(seq = seq, delete_messages = UpdateDeleteMessages(ids.toList(), peer))
    private fun dialog(unread: Int, read: Long? = null) = Dialog(peer = peer, chat_id = TEAM, open_ = true, unread_count = unread, read_max_id = read)
    private fun history(vararg ids: Long) = ids.map { new(null, it).new_message!!.message!! }
    private fun page(chat: Chat, unread: Int, vararg messages: Message, read: Long? = null) = GetChatsResult(listOf(dialog(unread, read)), listOf(chat), messages = messages.toList())

    private fun store(body: suspend Store.() -> Unit) = runTest {
        val database = InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), StandardTestDispatcher(testScheduler))
        try { Store(database).run { replaceAccount(person(1, "You"), listOf(page(chat(0, null), 0)), 0, 100); body() } } finally { database.close() }
    }
    private suspend fun Store.shown() = lines(TEAM, 50).first().value.lines
    private suspend fun Store.unread() = list().first().value.single().dialog.unread_count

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

    @Test fun `a chat that was only named beside another isn't ours yet`() = store {
        // The server names the chat a thread is in, also when it comes with the thread's own changes. That says nothing about what we have of it.
        store(listOf(step(new(1, 1), beside = UpdateSidecars(chats = listOf(chat(1, 1).copy(parent_chat_id = 5), Chat(id = 5, title = "Above", seq = 3)), dialogs = listOf(dialog(1))))))
        assertEquals(5L, store(listOf(account(Update(chat_permissions = UpdateChatPermissions(5))))).missing); assertNull(store(listOf(account(Update(chat_permissions = UpdateChatPermissions(TEAM))))).missing)
    }

    @Test fun `a sent message keeps its key when it comes back later than its number`() = store {
        enqueue(TEAM, 1, listOf(Letter(SendMessageInput(message = "x", random_id = 77))))
        store(listOf(name(1, 77))); assertEquals(listOf(77L), shown().map { it.key })
        store(listOf(step(new(1, 1, "x")))); assertEquals(listOf(77L to 1L), shown().map { it.key to it.message.id })
        store(listOf(step(new(1, 1), Update(seq = 2, edit_message = UpdateEditMessage(new(null, 1, "y").new_message!!.message))))); assertEquals(listOf(77L to "y"), shown().map { it.key to it.message.message })
    }

    private fun name(message: Long, random: Long) = Step(null, 0, 0, listOf(Update(update_message_id = UpdateMessageId(message, random))))

    @Test fun `messages the list no longer has are gone`() = store {
        store(listOf(step(new(1, 1), new(2, 2), new(3, 3))))
        replaceAccount(person(1, "You"), listOf(page(chat(4, 2), 2, *history(2).toTypedArray())), 0, 200); assertEquals(listOf(2L), shown().map { it.message.id })
        replaceAccount(person(1, "You"), listOf(page(chat(5, null), 0)), 0, 300); assertEquals(emptyList(), shown()); assertEquals(null, lines(TEAM, 50).first().value.from)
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

    @Test fun `an answer about a sent message from before the chat was cleared doesn't count`() = store {
        replaceAccount(person(1, "You"), listOf(page(chat(0, null), 0)), 0, 200)
        enqueue(TEAM, 1, listOf(Letter(SendMessageInput(message = "x", random_id = 77)))); store(listOf(name(1, 77))); val row = named().single()
        store(listOf(step(new(1, 1)), step(Update(seq = 2, clear_chat_history = UpdateClearChatHistory(peer_id = peer)))))
        enqueue(TEAM, 1, listOf(Letter(SendMessageInput(message = "x", random_id = 78)))); store(listOf(name(1, 78)))
        assertFalse(asking(TEAM) { settle(it, row, GetMessagesResult(history(1), seq = 1)) }); assertEquals(listOf<Sending?>(Sending.OnItsWay), shown().map { it.sending })
        assertTrue(asking(TEAM) { settle(it, named().single(), GetMessagesResult(seq = 2)) }); assertEquals(emptyList(), shown())
    }

    @Test fun `a line that nobody has to read shows in the chat list until something is deleted`() = store {
        val quiet = Update(seq = 3, new_message = UpdateNewMessage(history(3).single().copy(service_message = MessageService(thread_backlink = MessageServiceThreadBacklink()), counts_as_unread = false)))
        store(listOf(step(new(1, 1), new(2, 2), quiet))); assertEquals(3L, list().first().value.single().newest?.id); store(listOf(step(deleted(4, 1)))); assertEquals(2L, list().first().value.single().newest?.id)
    }

    @Test fun `a deleted message that was never stored is counted out too`() = store {
        replaceAccount(person(1, "You"), listOf(page(chat(3, 3), 3, *history(3).toTypedArray())), 0, 200)
        // The older messages were read after one of them had been deleted, and that is told later.
        asking(TEAM) { newest(it, GetChatHistoryResult(history(3).filter { message -> message.id == 3L }, seq = 3), 1) }
        asking(TEAM) { older(it, 3, GetChatHistoryResult(history(1), seq = 4), 50) }; assertEquals(3, unread()); store(listOf(step(deleted(4, 2)))); assertEquals(2, unread())
        // One that came and went while we were away didn't count here.
        store(listOf(step(Update(seq = 5, chat_skip_pts = UpdateChatSkipPts(TEAM)), new(6, 5), deleted(7, 4)))); assertEquals(3, unread())
    }

    @Test fun `what comes beside a page has its messages counted already`() = store {
        store(listOf(step(new(1, 1), new(2, 2), beside = UpdateSidecars(chats = listOf(chat(3, 3)), dialogs = listOf(dialog(3)))))); assertEquals(3, unread())
        store(listOf(step(new(3, 3)))); assertEquals(3, unread()); store(listOf(step(new(4, 4)))); assertEquals(4, unread())
    }

    @Test fun `reading takes the mark away`() = store {
        store(listOf(step(new(1, 1)), account(Update(mark_as_unread = UpdateMarkAsUnread(peer, true)), Update(update_read_max_id = UpdateReadMaxId(peer, 1, 0))))); assertEquals(false, list().first().value.single().dialog.unread_mark)
        store(listOf(account(Update(mark_as_unread = UpdateMarkAsUnread(peer, true))))); assertEquals(true, list().first().value.single().dialog.unread_mark)
    }

    @Test fun `a page asked for before the chat went does not bring it back`() = store {
        store(listOf(step(new(1, 1)), account(Update(user_removed_from_chat = UpdateUserRemovedFromChat(TEAM)))))
        val stored = store(listOf(step(new(2, 2), beside = UpdateSidecars(chats = listOf(chat(2, 2)), dialogs = listOf(dialog(2))))))
        assertEquals(mapOf<Bucket, Long?>(Bucket.Chat(TEAM) to null), stored.elsewhere); assertEquals(emptyList(), list().first().value); assertNull(chat(TEAM).first().value)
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

    @Test fun `the main list has the chats that the person keeps open`() = store {
        suspend fun set(how: (Dialog) -> Dialog): List<Long> { store(listOf(account(Update(chat_open = UpdateChatOpen(chat(0, null), how(dialog(0))))))); return list().first().value.filter { it.open }.map { it.id } }
        // Never opened, closed, and closed while it stays pinned.
        for (not in listOf<(Dialog) -> Dialog>({ it.copy(open_ = null) }, { it.copy(open_ = false) }, { it.copy(open_ = false, pinned = true) }, { it.copy(archived = true) }, { it.copy(chat_list_hidden = true) })) {
            assertEquals(emptyList(), set(not)); assertEquals(TEAM, chat(TEAM).first().value?.chat?.id); assertEquals(listOf(TEAM), set { it })
        }
    }

    @Test fun `a chat that isn't in the main list goes when the server's list no longer has it`() = store {
        store(listOf(account(Update(chat_open = UpdateChatOpen(chat(0, null), dialog(0).copy(open_ = false, archived = true)))))); replaceAccount(person(1, "You"), listOf(GetChatsResult()), 9, 200); assertNull(chat(TEAM).first().value)
    }

    @Test fun `moving a chat to a folder brings it back into the list`() = store {
        store(listOf(step(new(1, 1)), account(Update(dialog_archived = UpdateDialogArchived(peer, true))))); assertEquals(emptyList(), list().first().value.filter { it.open })
        store(listOf(account(Update(dialog_folder = UpdateDialogFolder(dialogs = listOf(dialog(0).copy(pinned = true))))))); assertEquals(1, list().first().value.single { it.open }.dialog.unread_count)
    }

    @Test fun `what is said in a call stays out of the chat list`() = store {
        val quiet = Update(seq = 2, new_message = UpdateNewMessage(history(2).single().copy(service_message = MessageService(grid_transcript = MessageServiceGridTranscript()), counts_as_unread = false)))
        store(listOf(step(new(1, 1), quiet))); assertEquals(1L, list().first().value.single().newest?.id); assertEquals(1, unread()); assertEquals(listOf(2L, 1), shown().map { it.message.id })
        assertEquals(emptySet(), store(listOf(step(deleted(3, 1)))).gone); assertNull(list().first().value.single().newest)
    }

    @Test fun `the screen shows a message once while it moves from sending to sent`() = runTest {
        val database = InlineDatabase.open(Room.inMemoryDatabaseBuilder<InlineDatabase>(), StandardTestDispatcher(testScheduler)); val store = Store(database); val seen = ArrayList<List<Long>>()
        store.replaceAccount(person(1, "You"), listOf(page(chat(0, null), 0)), 0, 100)
        val watching = launch { store.lines(TEAM, 50).collect { seen += it.value.lines.map { line -> line.key } } }
        for (yields in 0..40) {
            val key = 1000L + yields; val id = yields + 1L; store.enqueue(TEAM, 1, listOf(Letter(SendMessageInput(message = "x", random_id = key))))
            launch { store.store(listOf(name(id, key))); store.store(listOf(step(new(id.toInt(), id)))) }; repeat(yields) { kotlinx.coroutines.yield() }; testScheduler.advanceUntilIdle()
        }
        watching.cancel(); store.close()
        assertEquals(emptyList(), seen.filter { it.size != it.toSet().size }); assertEquals((1..41).toList(), seen.map { it.size }.distinct())
    }

    private fun edited(seq: Int, id: Long, text: String) = Update(seq = seq, edit_message = UpdateEditMessage(history(id).single().copy(message = text, rev = seq.toLong())))
    private fun cleared(seq: Int) = Update(seq = seq, clear_chat_history = UpdateClearChatHistory(peer_id = peer))
    private fun asOf(seq: Long, vararg ids: Long) = GetChatHistoryResult(history(*ids), seq = seq)

    @Test fun `what changed while messages were asked for is on top of them`() = store {
        val changes = listOf(step(edited(4, 2, "new"), deleted(5, 1), new(6, 4)), Step(null, 0, 0, listOf(Update(update_reaction = UpdateReaction(Reaction("+", BOB, 3, TEAM))))))
        // The newest ones, of which only the last is here, and the ones before that.
        replaceAccount(person(1, "You"), listOf(page(chat(3, 3), 1, *history(3).toTypedArray(), read = 2)), 0, 200)
        asking(TEAM) { store(changes); assertTrue(newest(it, asOf(3, 1, 2, 3), 50)) }
        fun List<chat.inline.core.data.Line>.all() = map { Triple(it.message.id, it.message.message, it.message.reactions?.reactions.orEmpty().size) }
        val right = listOf(Triple(4L, "4", 0), Triple(3L, "3", 1), Triple(2L, "new", 0)); assertEquals(right, shown().all()); assertEquals(2, unread())
        replaceAccount(person(1, "You"), listOf(page(chat(13, 3), 1, *history(3).toTypedArray(), read = 2)), 0, 300); asking(TEAM) { assertTrue(newest(it, asOf(13, 3), 1)) }
        asking(TEAM) { store(listOf(step(edited(14, 2, "new"), deleted(15, 1)))); assertTrue(older(it, 3, asOf(13, 1, 2), 50)) }
        assertEquals(listOf("3", "new"), shown().map { it.message.message }); assertTrue(lines(TEAM, 50).first().value.complete)
    }

    @Test fun `a reaction that was missed comes with the page, also for a message that was edited meanwhile`() = store {
        store(listOf(step(new(1, 1), new(2, 2)))); val read = history(2).single().copy(reactions = MessageReactions(listOf(Reaction("+", BOB, 2, TEAM))))
        asking(TEAM) { store(listOf(step(edited(3, 2, "new")))); assertTrue(newest(it, GetChatHistoryResult(listOf(read) + history(1), seq = 2), 50)) }
        assertEquals("new" to 1, shown().first().message.let { it.message to it.reactions?.reactions?.size })
    }

    @Test fun `an edit of a sent message that comes before the message itself isn't lost`() = store {
        enqueue(TEAM, 1, listOf(Letter(SendMessageInput(message = "x", random_id = 77)))); store(listOf(name(1, 77))); asking(TEAM) { newest(it, asOf(0), 50) }
        asking(TEAM) { store(listOf(step(edited(1, 1, "new")))); assertTrue(settle(it, named().single(), GetMessagesResult(history(1), seq = 0))) }; assertEquals(listOf(77L to "new"), shown().map { it.key to it.message.message })
    }

    @Test fun `a message that is sent while the chat is read stays the same line on screen`() = store {
        enqueue(TEAM, 1, listOf(Letter(SendMessageInput(message = "x", random_id = 77))))
        asking(TEAM) { store(listOf(name(1, 77), step(new(1, 1, "x")))); assertTrue(newest(it, asOf(0), 50)) }; assertEquals(listOf(77L to 1L), shown().map { it.key to it.message.id })
    }

    @Test fun `messages from before the chat was cleared or read anew don't come back`() {
        suspend fun Store.old(asked: chat.inline.core.data.Asked) { assertFalse(newest(asked, asOf(3, 1, 2, 3), 50)); assertFalse(older(asked, 3, asOf(3, 1, 2), 50)) }
        store { store(listOf(step(new(1, 1), new(2, 2), new(3, 3)))); asking(TEAM) { store(listOf(step(cleared(4)))); old(it) }; assertEquals(emptyList(), shown()) }
        // The new list has it without the message that came and went, and so has the chat by itself.
        store {
            store(listOf(step(new(1, 1), new(2, 2), new(3, 3))))
            asking(TEAM) { store(listOf(step(new(4, 4)))); replaceAccount(person(1, "You"), listOf(page(chat(5, 3), 3, *history(3).toTypedArray())), 0, 200); old(it); assertTrue(newest(it, asOf(5, 1, 2, 3), 50)) }; assertEquals(listOf(3L, 2, 1), shown().map { it.message.id })
        }
        store {
            store(listOf(step(new(1, 1), new(2, 2), new(3, 3))))
            asking(TEAM) { store(listOf(step(new(4, 4)))); replaceChat(GetChatResult(chat(5, 3), dialog(3)), history(3).single(), justOne = true); old(it); assertTrue(newest(it, asOf(5, 1, 2, 3), 50)) }; assertEquals(listOf(3L, 2, 1), shown().map { it.message.id })
        }
    }

    @Test fun `the message that the list shows says nothing about others`() = store {
        for (one in listOf<suspend Store.() -> Unit>({ replaceAccount(person(1, "You"), listOf(page(chat(3, 3), 3, *history(3).toTypedArray())), 0, 200) }, { replaceChat(GetChatResult(chat(5, 3), dialog(3)), history(3).single(), justOne = true) })) {
            one(); assertNull(lines(TEAM, 50).first().value.from); assertEquals(listOf(3L), shown().map { it.message.id })
        }
        // One that came and went doesn't make us ask for the chat again, and the very next one leaves nothing out.
        assertEquals(emptySet(), store(listOf(step(deleted(6, 4)))).unclear); store(listOf(step(new(7, 5)))); assertEquals(5L, lines(TEAM, 50).first().value.from)
        replaceChat(GetChatResult(chat(8, 3), dialog(3)), history(3).single(), justOne = true); store(listOf(step(new(9, 4)))); assertEquals(3L, lines(TEAM, 50).first().value.from); assertEquals(listOf(4L, 3), shown().map { it.message.id })
    }

    /** A new kind of update has to be placed: in the stream it is numbered in, or here among those without a number. */
    @Test fun `every update has a place`() {
        val without = setOf(
            "update_message_id", "update_compose_action", "update_user_status", "update_reaction", "delete_reaction", "new_message_notification", "bot_presence",
            "compose_suggestion", "zen",
            "chat_has_new_updates", "space_has_new_updates", "user_has_new_updates",
        )
        val kinds = Update::class.java.declaredFields.filter { it.getAnnotation(WireField::class.java)?.oneofName == "update" }
        val source = java.io.File("src/main/kotlin/chat/inline/core/engine/Sync.kt").readText().substringAfter("internal fun Update.buckets(")
        val placed = kinds.map { it.name }.filter { Regex("\\b$it\\b").containsMatchIn(source) }.toSet()
        assertEquals(emptySet(), kinds.map { it.name }.toSet() - placed - without, "not placed"); assertEquals(emptySet(), placed intersect without)
        assertEquals(listOf(Bucket.Chat(TEAM)), new(1, 1).buckets { null })
        assertEquals(listOf(Bucket.Chat(TEAM)), Update(delete_messages = UpdateDeleteMessages(listOf(1), Peer(user = PeerUser(BOB)))).buckets { TEAM.takeIf { _ -> it == BOB } })
    }

    @Test fun `a damaged database is told from trouble that passes`() = runTest {
        val folder = java.nio.file.Files.createTempDirectory("ruined").toFile(); val file = folder.resolve("account.db"); val dispatcher = StandardTestDispatcher(testScheduler)
        fun open() = InlineDatabase.open(Room.databaseBuilder<InlineDatabase>(file.path), dispatcher).let { it to Store(it) }
        suspend fun says() = open().let { (database, store) -> try { store.check(); null } catch (trouble: Exception) { trouble.ruined() } finally { database.close() } }
        try {
            assertEquals(null, says()); assertEquals(null, says())
            // Something else has the same name, or the file was damaged in the middle.
            val whole = file.readBytes(); file.writeText("This isn't a database, and never was one. ".repeat(200)); assertEquals(true, says())
            file.writeBytes(whole.also { all -> for (i in 100 until all.size) all[i] = 0x5A }); assertEquals(true, says())
            assertEquals(false, java.io.IOException("Error code: 13, message: database or disk is full").ruined()); assertEquals(true, RuntimeException("no", java.io.IOException("Error code: 267, message: damaged")).ruined())
            assertEquals(true, IllegalStateException("A migration from 2 to 1 was required but not found.").ruined()); assertEquals(false, IllegalStateException("closed").ruined())
        } finally { folder.deleteRecursively() }
    }
}
