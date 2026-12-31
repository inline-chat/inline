package chat.inline.core.data

import chat.inline.core.engine.Bucket
import chat.inline.protocol.Chat
import chat.inline.protocol.Dialog
import chat.inline.protocol.Message
import chat.inline.protocol.MessageAck
import chat.inline.protocol.MessageAttachments
import chat.inline.protocol.MessageReactions
import chat.inline.protocol.Peer
import chat.inline.protocol.Space
import chat.inline.protocol.Update
import chat.inline.protocol.UpdateClearChatHistory
import chat.inline.protocol.UpdateSidecars
import chat.inline.protocol.User

/** What one commit changed. Screens get these after it, and read again only what they can't take from here. */
class Commit {
    /** Its number. What is read after it has it in it. */
    var at = 0L
    /** Something the lists show that isn't about single chats: people and spaces, or all of it. */
    var lists = false
    /** The chats that the lists have to read again. */
    val listed = HashSet<Long>()
    /** Someone is new here or has changed. */
    var people = false
    val chats = HashMap<Long, ChatChange>()
    /** Messages that changed or went and aren't stored, by chat. A copy that someone still has is out of date. 0: it can be any of the chat. */
    val elsewhere = HashSet<Pair<Long, Long>>()
    /** Messages of others that weren't here before and count as unread. Not those that were read as a page of what is older. */
    val fresh = ArrayList<Message>()
    fun chat(id: Long) = chats.getOrPut(id, ::ChatChange)
}

class ChatChange {
    /** New and changed messages, and null for removed ones. */
    val messages = HashMap<Long, Line?>()
    /** More changed than [messages] says. */
    var all = false
    var outgoing = false
}

/**
 * What changes in a chat while messages of it are being asked for. The answer has them as they were at some moment in
 * between, so these changes are made once more on top of it ([Writing.again]).
 */
internal class Asked(val chat: Long) {
    /** An answer from before this doesn't fit what is here. */
    var from = 0L
        private set
    val changes = ArrayList<Pair<Update, Boolean>>()

    /** What is here is as of [at], whatever came before. */
    fun restart(at: Long) { from = at; changes.clear() }
}

/**
 * One transaction.
 *
 * Unread messages: a copy of a dialog comes with their number, and says how far its chat was then ([DialogRow.asOf]).
 * Changes of the chat after that are added here, one by one. Reading only goes forward.
 */
internal class Writing(private val tables: Tables, private val me: Long, private val asked: Collection<Asked> = emptyList()) {
    val commit = Commit()
    /** Buckets that are gone with this transaction. */
    val gone = HashSet<Bucket>()
    /** What isn't known well enough to be kept level. It has to be read whole. */
    val unclear = HashSet<Bucket>()
    /** Chats whose dialog was written. */
    val touched = HashSet<Bucket>()
    /** The lowest of the chats that became ours, or may have. */
    var missing: Long? = null
        private set

    suspend fun put(user: User) {
        val before = tables.user(user.id); val full = before?.let(User.ADAPTER::decode)?.takeIf { user.min == true && it.min != true }
        // Some are only an ID. Others say who someone is, and leave out the rest.
        if (before != null && user.min == true && user.first_name == null && user.last_name == null && user.username == null) return
        val content = (full?.copy(first_name = user.first_name, last_name = user.last_name, username = user.username, badge = user.badge, bot = user.bot, bot_info = user.bot_info, profile_photo = user.profile_photo) ?: user).encode()
        if (before?.contentEquals(content) == true) return
        tables.put(UserRow(user.id, content))
        if (before == null || User.ADAPTER.decode(before).seen() != User.ADAPTER.decode(content).seen()) { commit.lists = true; commit.people = true }
    }

    suspend fun put(space: Space) {
        val before = tables.space(space.id); val content = space.encode(); if (before?.contentEquals(content) == true) return
        tables.put(SpaceRow(space.id, content)); if (before == null || Space.ADAPTER.decode(before).seen() != space.seen()) commit.lists = true
    }

    /** Without what no screen shows. The address of a photo is another one in every answer. */
    private fun User.seen() = copy(profile_photo = profile_photo?.copy(cdn_url = null))
    private fun Space.seen() = copy(photo_url = photo_url?.let { "" }, seq = null)

    // ---- chats ----

    /** A copy of a chat, made at [at]. One from before what is stored changes nothing. */
    suspend fun put(chat: Chat, at: Int = chat.seq ?: 0) {
        val stored = tables.chat(chat.id)
        if (stored != null && at < maxOf(position(chat.id) ?: 0, (Chat.ADAPTER.decode(stored.content).seq ?: 0).toLong())) return
        write(chat, stored)
    }

    /** Keeps what we know about the chat's messages: that the server has newer ones doesn't mean that we do. */
    private suspend fun write(chat: Chat, stored: ChatRow?) {
        tables.put(ChatRow(chat.id, chat.peer_id?.user?.user_id, chat.parent_chat_id, chat.space_id, chat.date ?: 0, stored?.newest, stored?.heldFrom, chat.encode()))
        commit.listed += chat.id
    }

    private suspend fun change(id: Long, how: (Chat) -> Chat) { tables.chat(id)?.let { write(how(Chat.ADAPTER.decode(it.content)), it) } }

    /** Which messages of the chat are stored. */
    suspend fun hold(chat: Long, how: suspend (ChatRow) -> ChatRow) { tables.chat(chat)?.let { tables.put(how(it)); commit.listed += chat } }

    /** With the threads in it, which nobody but the chat leads to. What was written and not sent yet stays: the chat can come back, unless it is gone [forEver]. */
    suspend fun removeChat(id: Long, forEver: Boolean = false) {
        for (thread in tables.children(id)) if (thread != id) removeChat(thread, forEver)
        if (forEver) { tables.removeAllOutgoing(id); commit.chat(id).outgoing = true }
        tables.removeMessages(id, Long.MAX_VALUE); tables.removeDialog(id); tables.removeChat(id); forget(Bucket.Chat(id))
        commit.listed += id; commit.chat(id).all = true
    }

    private suspend fun removeSpace(id: Long) { tables.removeSpace(id); forget(Bucket.Space(id)); commit.lists = true }
    suspend fun forget(bucket: Bucket) { tables.forget(bucket.kind, bucket.number); gone += bucket; unclear -= bucket }

    /** The chat became ours, or may have, and so did the threads in it: the server's list has to be read from there on. A later start knows that too. */
    private suspend fun expect(chat: Long) {
        missing = minOf(missing ?: chat, chat)
        tables.missing(minOf(tables.account()?.missing ?: chat, chat))
    }

    /** The threads in a chat, and in those, that the server's list named. */
    private suspend fun listedIn(chat: Long): List<Long> = tables.children(chat).filter { it != chat }.flatMap { thread -> listedIn(thread) + listOfNotNull(thread.takeIf { tables.dialog(it)?.listed == true }) }

    /** The chat isn't ours any more. Of the threads in it some still can be, and only the server's list says which. */
    suspend fun removeWithThreads(chat: Long) { val threads = listedIn(chat); removeChat(chat); threads.minOrNull()?.let { expect(it) } }

    suspend fun removeAllBut(chats: Set<Long>, spaces: Set<Long>) {
        for (id in tables.listed()) if (id !in chats) removeChat(id)
        for (id in tables.spaces()) if (id !in spaces) removeSpace(id)
    }

    /** A chat as the server's list has it: all we know of its [messages] is the newest one. [first]: nothing was here before, so nothing in it is news. */
    suspend fun begin(chat: Chat, messages: List<Message>, first: Boolean = false) {
        val newest = chat.last_msg_id; val before = tables.chat(chat.id)?.newest
        tables.put(PositionRow(2, chat.id, (chat.seq ?: 0).toLong())); put(chat)
        replaceMessages(chat.id, newest ?: 0, Long.MAX_VALUE, messages.map { it.unsure() }, whole = false); newest?.let { removeBefore(chat.id, it) }
        // There can be others after it, such as what was said in a call. The list says nothing of those.
        hold(chat.id) { it.with(newest = newest, heldFrom = null) }
        commit.chat(chat.id).all = true; commit.elsewhere += chat.id to 0; restart(chat.id, (chat.seq ?: 0).toLong())
        if (!first) found(chat.id, before)
    }

    /** The chat was read as a whole, and nobody said which of its messages are new. Its newest one is, if it is after the one that was the newest [before]. */
    suspend fun found(chat: Long, before: Long?) {
        val newest = tables.chat(chat)?.newest?.takeIf { it > (before ?: 0) } ?: return
        tables.message(chat, newest)?.let { Message.ADAPTER.decode(it.content) }?.takeIf { it.counts }?.let { commit.fresh += it }
    }

    private suspend fun position(chat: Long): Long? = tables.position(2, chat)
    private suspend fun chatOf(peer: Peer?): Long? = peer?.chat?.chat_id ?: peer?.user?.user_id?.let { tables.direct(it) }

    // ---- dialogs ----

    /** A copy of a dialog, made when its chat was at [at]. Its number of unread messages is of that moment, so it is taken only if nothing was read or came here since. */
    suspend fun put(dialog: Dialog, at: Long) {
        val chat = dialog.chat_id?.takeIf { it != 0L } ?: chatOf(dialog.peer) ?: return
        val row = tables.dialog(chat); val old = row?.let { Dialog.ADAPTER.decode(it.content) }
        // Where it is silent about these, they are what they were.
        val dialog = if (old == null) dialog else dialog.copy(unread_mentions_count = dialog.unread_mentions_count ?: old.unread_mentions_count, unread_reactions_count = dialog.unread_reactions_count ?: old.unread_reactions_count)
        val read = dialog.read_max_id ?: 0; val readHere = old?.read_max_id ?: 0
        val here = maxOf(row?.asOf ?: 0, position(chat) ?: 0)
        when {
            at >= here && (old == null || read >= readHere) -> write(chat, dialog, at)
            old == null || read > readHere -> read(chat, dialog, at)
            else -> write(chat, dialog.copy(read_max_id = old.read_max_id, unread_count = old.unread_count), row.asOf)
        }
    }

    private suspend fun write(chat: Long, dialog: Dialog, asOf: Long) {
        // The chat's ID stays with it: not every dialog the server sends names its chat.
        val whole = dialog.copy(chat_id = chat); val listed = dialog.chat_list_hidden != true
        tables.put(DialogRow(chat, listed, listed && dialog.open_ == true && dialog.archived != true, dialog.pinned == true, asOf, whole.encode())); commit.listed += chat; touched += Bucket.Chat(chat)
        if (listed && position(chat) == null) unclear += Bucket.Chat(chat)
    }

    /**
     * Stores a dialog whose unread messages changed. If all of them are stored they are counted here, as of the change
     * [seq] or what is stored. False if not: then it has the number it came with, which the server counted at some other moment.
     */
    private suspend fun read(chat: Long, dialog: Dialog, at: Long, seq: Long = 0): Boolean {
        val held = countedFrom(chat); val position = position(chat); val here = maxOf(seq, position ?: 0); val read = dialog.read_max_id ?: 0
        val counted = position != null && held != null && held <= read + 1
        if (counted) write(chat, dialog.copy(unread_count = tables.unread(chat, read)), here) else write(chat, dialog, maxOf(at, here))
        return counted
    }

    /** Every message from this one on that counts as unread is stored: the list brings the newest that does, and what it is silent about doesn't. */
    private suspend fun countedFrom(chat: Long): Long? = tables.chat(chat)?.let { row -> row.heldFrom ?: row.newest?.takeIf { tables.message(chat, it) != null } }

    private suspend fun changeDialog(peer: Peer?, how: (Dialog) -> Dialog) {
        val chat = chatOf(peer) ?: return; touched += Bucket.Chat(chat)
        val row = tables.dialog(chat) ?: return
        write(row.chat, how(Dialog.ADAPTER.decode(row.content)), row.asOf)
    }

    /** Whether the unread number can have this message in it, as of before the change [seq]. */
    private suspend fun unread(chat: Long, message: Long, seq: Long): Boolean {
        val row = tables.dialog(chat) ?: return false; val dialog = Dialog.ADAPTER.decode(row.content)
        return seq > row.asOf && message > (dialog.read_max_id ?: 0) && (dialog.unread_count ?: 0) > 0
    }

    /** One unread message more or less with the change [seq] of the chat, unless the stored number has that in it already. */
    private suspend fun count(chat: Long, message: Long, by: Int, seq: Long) {
        val row = tables.dialog(chat) ?: return; val dialog = Dialog.ADAPTER.decode(row.content)
        if (seq > row.asOf && message > (dialog.read_max_id ?: 0)) write(chat, dialog.copy(unread_count = maxOf(0, (dialog.unread_count ?: 0) + by)), row.asOf)
    }

    // ---- messages ----

    /**
     * [whole]: nothing is left out. Edits that the server pushes, and the messages in the chat list, say nothing about
     * reactions and attachments. With [current] those are right even if the message was edited since, because what
     * changed about them later is made once more after this. Who has seen to it is said only where it is asked for.
     */
    suspend fun put(message: Message, whole: Boolean, current: Boolean = false, fresh: Boolean = false) {
        val row = tables.message(message.chat_id, message.id); val stored = row?.let { Message.ADAPTER.decode(it.content) }
        // Two answers can cross on their way. The later version stays.
        if (stored != null && (stored.rev ?: 0) > (message.rev ?: 0)) {
            if (current) write(stored.copy(reactions = message.reactions, attachments = message.attachments).with(message.keeping(stored).states).keeping(null), row.random, row)
            return
        }
        if (fresh && row == null && message.counts) commit.fresh += message
        val sentAs = tables.sentAs(message.chat_id, message.id)
        if (sentAs != null) { tables.removeOutgoing(sentAs); commit.chat(message.chat_id).outgoing = true }
        write((if (whole || stored == null) message else message.copy(reactions = stored.reactions, attachments = stored.attachments)).keeping(stored), row?.random ?: sentAs, row)
    }

    private suspend fun write(message: Message, random: Long?, stored: MessageRow?) {
        val content = message.encode(); val chat = message.chat_id
        if (stored != null && stored.random == random && stored.content.contentEquals(content)) return
        tables.put(MessageRow(chat, message.id, message.date, random, message.counts, content))
        commit.chat(chat).messages[message.id] = Line(random ?: message.id, message)
        if (tables.chat(chat)?.newest == message.id) commit.listed += chat
    }

    private suspend fun change(chat: Long, id: Long, how: (Message) -> Message) {
        val row = tables.message(chat, id) ?: return
        write(how(Message.ADAPTER.decode(row.content)), row.random, row)
    }

    private suspend fun remove(chat: Long, ids: Collection<Long>) {
        for (id in ids) {
            if (tables.removeMessage(chat, id) > 0) commit.chat(chat).messages[id] = null else commit.elsewhere += chat to id
            // One of ours that was deleted before we got it back.
            tables.sentAs(chat, id)?.let { tables.removeOutgoing(it); commit.chat(chat).outgoing = true }
        }
    }

    /** After every deletion the server looks for the one that its list shows, and then passes over lines that don't count. */
    private suspend fun checkNewest(chat: Long, deleted: Collection<Long>) {
        val newest = tables.chat(chat)?.newest ?: return
        if (newest in deleted || tables.message(chat, newest)?.let { Message.ADAPTER.decode(it.content).quiet } == true) findNewest(chat)
    }

    /** The one the chat list shows, after the old one went. */
    private suspend fun findNewest(chat: Long) = hold(chat) { row ->
        val from = row.heldFrom ?: row.newest ?: return@hold row
        var last = tables.last(chat, from, Long.MAX_VALUE)
        while (last != null && Message.ADAPTER.decode(last.content).quiet) last = tables.last(chat, from, last.id)
        // Nothing we hold, but the server has older ones.
        if (last == null && row.heldFrom != 0L) unclear += Bucket.Chat(chat)
        row.with(newest = last?.id)
    }

    /** Messages from [from] to [to] are exactly these, and those that came while they were [asked] for. */
    suspend fun replaceMessages(chat: Long, from: Long, to: Long, messages: List<Message>, whole: Boolean, asked: Asked? = null) {
        val there = messages.mapTo(HashSet()) { it.id }; asked?.changes?.mapNotNullTo(there) { (update) -> update.new_message?.message?.id }
        for (id in tables.ids(chat, from, to)) if (id !in there) { tables.removeMessage(chat, id); commit.chat(chat).messages[id] = null }
        messages.forEach { put(it, whole, current = asked != null) }
        asked?.let { again(it) }
    }

    /** Nobody tells us any more what happens to these, and they would still be shown where others answer them. The one that the lists show is as new as the rest: it can be from before a long call. */
    suspend fun removeBefore(chat: Long, first: Long, but: Long = 0) { tables.removeBefore(chat, first, but); commit.chat(chat).all = true }

    /** What changed while they were asked for, on top of the messages that came. Only the messages need it: the rest has these changes already. */
    suspend fun again(asked: Asked) {
        for ((update, whole) in asked.changes) { change(update, whole); update.delete_messages?.let { remove(asked.chat, it.message_ids) } }
    }

    /** What a change does to a message as such. Done twice it is the same as once. */
    private suspend fun change(update: Update, whole: Boolean) {
        update.new_message?.message?.let { put(it, whole, fresh = true) }
        update.edit_message?.message?.let { if (tables.message(it.chat_id, it.id) != null) put(it, whole) else commit.elsewhere += it.chat_id to it.id }
        update.update_reaction?.reaction?.let { new ->
            change(new.chat_id, new.message_id) { it.copy(reactions = MessageReactions((it.reactions?.reactions.orEmpty().filterNot { old -> old.user_id == new.user_id && old.emoji == new.emoji }) + new)) }
        }
        update.delete_reaction?.let { old ->
            change(old.chat_id, old.message_id) { it.copy(reactions = MessageReactions(it.reactions?.reactions.orEmpty().filterNot { r -> r.user_id == old.user_id && r.emoji == old.emoji })) }
        }
        update.acknowledgement?.let { new ->
            new.user?.let { put(it.copy(min = true)) }; val ack = new.message_ack ?: MessageAck(new.max_id, new.user_id, new.revision, new.cleared)
            change(new.chat_id, ack.message_id) { it.with(ack) }
        }
        // Such as the preview of a link, which comes after the message. One with nothing in it was taken away.
        update.message_attachment?.let { new ->
            val one = new.attachment ?: return@let; val chat = new.chat_id.takeIf { it != 0L } ?: chatOf(new.peer_id) ?: return@let; val empty = one.url_preview == null && one.external_task == null
            change(chat, new.message_id) { message ->
                val before = message.attachments?.attachments.orEmpty(); val at = before.indexOfFirst { it.id == one.id }
                message.copy(attachments = MessageAttachments(if (empty) before.filterNot { it.id == one.id } else if (at >= 0) before.toMutableList().also { it[at] = one } else before + one))
            }
        }
    }

    private suspend fun messagesOf(update: Update): Long? = update.new_message?.message?.chat_id ?: update.edit_message?.message?.chat_id ?: update.update_reaction?.reaction?.chat_id ?: update.delete_reaction?.chat_id ?: update.acknowledgement?.chat_id ?: update.message_attachment?.let { new -> new.chat_id.takeIf { it != 0L } ?: chatOf(new.peer_id) } ?: chatOf(update.delete_messages?.peer_id)
    fun restart(chat: Long, at: Long) { for (one in asked) if (one.chat == chat) one.restart(at) }

    private suspend fun clear(clear: UpdateClearChatHistory, date: Long?, seq: Long) {
        clear.deleted_chat_ids.forEach { removeChat(it, forEver = true) }
        val space = clear.space_id
        if (space == null) clear(chatOf(clear.peer_id) ?: return, clear.before_date ?: Long.MAX_VALUE, seq)
        // Not in the order of the chats' own changes, so messages written since can be here already.
        else for (chat in tables.inSpace(space)) clear(chat, clear.before_date ?: date ?: return, 0)
    }

    private suspend fun clear(chat: Long, before: Long, seq: Long) {
        tables.removeMessages(chat, before); commit.chat(chat).all = true
        // Without a number no answer can be told to be from after it.
        restart(chat, if (seq > 0) seq else Long.MAX_VALUE)
        if (before == Long.MAX_VALUE) hold(chat) { it.with(newest = null, heldFrom = 0) }
        else {
            findNewest(chat)
            // The server rounds the date it tells us, and deletes by the exact one. Those of that second and before are read again when someone gets there.
            tables.lastAt(chat, before)?.let { last ->
                if ((tables.chat(chat)?.newest ?: 0) <= last) unclear += Bucket.Chat(chat) else hold(chat) { it.with(newest = it.newest, heldFrom = it.heldFrom?.let { from -> maxOf(from, last + 1) }) }
            }
        }
        val dialog = tables.dialog(chat)?.let { Dialog.ADAPTER.decode(it.content) } ?: return
        if ((dialog.unread_count ?: 0) > 0 && !read(chat, dialog, seq, seq)) unclear += Bucket.Chat(chat)
    }

    // ---- updates ----

    /** What updates are about, as it is now. It comes with them, and goes in before them. */
    suspend fun put(beside: UpdateSidecars) {
        beside.users.forEach { put(it) }; beside.spaces.forEach { put(it) }; beside.chats.forEach { put(it) }
        val at = beside.chats.associate { it.id to (it.seq ?: 0).toLong() }
        beside.dialogs.forEach { put(it, at[it.chat_id] ?: 0) }
    }

    /** [whole]: the server was asked for it, and didn't push it. */
    suspend fun apply(update: Update, whole: Boolean) {
        val seq = (update.seq ?: 0).toLong()
        if (asked.isNotEmpty()) messagesOf(update)?.let { chat -> for (one in asked) if (one.chat == chat) one.changes += update to whole }
        change(update, whole)
        update.new_message?.message?.let { message ->
            hold(message.chat_id) {
                // Everything after it will come in order. If it is the very next one, nothing is missing before it either.
                val next = it.newest == message.id - 1 && tables.message(it.id, message.id - 1) != null
                it.with(newest = if (message.transcript) it.newest else maxOf(message.id, it.newest ?: 0), heldFrom = it.heldFrom ?: if (next) it.newest else message.id)
            }
            if (message.counts) count(message.chat_id, message.id, +1, seq)
        }
        update.delete_messages?.let { deleted ->
            val chat = chatOf(deleted.peer_id) ?: return; val held = countedFrom(chat) ?: Long.MAX_VALUE; var untold = false
            for (id in deleted.message_ids) {
                val message = tables.message(chat, id)
                if (message?.counts == true) count(chat, id, -1, seq)
                if (message == null && id >= held) untold = true
                // Of one from before those we hold only the server knows whether it counted.
                if (message == null && id < held && unread(chat, id, seq)) unclear += Bucket.Chat(chat)
            }
            remove(chat, deleted.message_ids); checkNewest(chat, deleted.message_ids)
            // One came and went while we were away, or it was gone already when we read its page. The ones that are left tell, if we have them all.
            if (untold) tables.dialog(chat)?.let { if (seq > it.asOf) read(chat, Dialog.ADAPTER.decode(it.content), it.asOf, seq) }
        }
        update.update_message_id?.let { named ->
            val row = tables.sending(named.random_id) ?: return
            val message = tables.message(row.chat, named.message_id)
            commit.chat(row.chat).outgoing = true
            if (message == null) tables.put(OutgoingRow(row.random, row.place, row.chat, row.date, named.message_id, false, row.content))
            else { tables.removeOutgoing(row.random); write(Message.ADAPTER.decode(message.content), row.random, message) }
        }
        update.clear_chat_history?.let { clear(it, update.date, seq) }

        update.new_chat?.let { new -> new.user?.let { put(it) }; new.chat?.let { put(it, maxOf(it.seq ?: 0, update.seq ?: 0)) } }
        update.chat_moved?.chat?.let { put(it, maxOf(it.seq ?: 0, update.seq ?: 0)) }
        update.chat_info?.let { new -> change(new.chat_id) { it.copy(title = new.title ?: it.title, emoji = new.emoji?.ifEmpty { null } ?: it.emoji.takeIf { new.emoji == null }, untitled = new.untitled ?: it.untitled) } }
        update.chat_visibility?.let { new -> change(new.chat_id) { it.copy(is_public = new.is_public) } }
        update.delete_chat?.let { removeChat(chatOf(it.peer_id) ?: return, forEver = true) }
        // A thread in the chat can still be ours, when we were added to the thread itself. Only the server can tell.
        update.user_removed_from_chat?.let { removeWithThreads(it.chat_id) }
        update.user_added_to_chat?.let { expect(it.chat_id) }
        // All that is said when we are added again to a thread in a chat of others.
        update.chat_permissions?.let { if (position(it.chat_id) == null) expect(it.chat_id) }
        update.space_member_add?.user?.let { put(it) }

        // The chat and the dialog in it are as they were when it was opened, also when that is read much later.
        update.chat_open?.let { open -> open.user?.let { put(it) }; open.chat?.let { put(it) }; open.dialog?.let { put(it.copy(chat_id = it.chat_id ?: open.chat?.id), (open.chat?.seq ?: 0).toLong()) }; open.chat?.let { if (position(it.id) == null) unclear += Bucket.Chat(it.id) } }
        update.dialog_archived?.let { new -> changeDialog(new.peer_id) { it.copy(archived = new.archived) } }
        update.update_read_max_id?.let { new ->
            val chat = chatOf(new.peer_id) ?: return; touched += Bucket.Chat(chat)
            val row = tables.dialog(chat) ?: return; val dialog = Dialog.ADAPTER.decode(row.content).copy(unread_mark = false); val readHere = dialog.read_max_id ?: 0
            if (new.read_max_id > readHere) read(row.chat, dialog.copy(read_max_id = new.read_max_id, unread_count = new.unread_count), row.asOf)
            else if (new.read_max_id == readHere) write(row.chat, dialog, row.asOf)
        }
        update.mark_as_unread?.let { new -> changeDialog(new.peer_id) { it.copy(unread_mark = new.unread_mark) } }
        // Moving a chat between folders brings it back into the list.
        update.dialog_folder?.dialogs?.forEach { put(it, 0) }
        update.unread_activity?.let { new -> changeDialog(new.peer_id) { it.copy(unread_mentions_count = new.unread_mentions_count, unread_reactions_count = new.unread_reactions_count) } }

        update.dialog_notification_settings?.let { new -> changeDialog(new.peer_id) { it.copy(notification_settings = new.notification_settings) } }
        update.dialog_follow_mode?.let { new -> changeDialog(new.peer_id) { it.copy(follow_mode = new.follow_mode) } }

        update.updated_user?.user?.let { put(it) }
        update.space_profile?.let { new -> tables.space(new.space_id)?.let { put(Space.ADAPTER.decode(it).copy(photo_file_unique_id = new.photo_file_unique_id, photo_url = new.photo_url, is_pro = new.is_pro)) } }
        update.join_space?.space?.let { put(it); if (tables.position(1, it.id) == null) unclear += Bucket.Space(it.id) }
        // Leaving a space takes its chats along. The server doesn't name them.
        update.space_member_delete?.let { left ->
            if (left.user_id != me) return
            tables.inSpace(left.space_id).forEach { removeChat(it) }; removeSpace(left.space_id)
            // A thread can have been moved into the space or out of it without our knowing. The server's list says what is left.
            unclear += Bucket.Account
        }
    }
}

/** One of the unread messages until it is read. */
internal val Message.counts get() = !out_ && if (service_message != null) counts_as_unread == true else counts_as_unread != false

/** A line that nobody has to read, such as "linked from another thread". The chat list shows it only while it is new. */
internal val Message.quiet get() = service_message != null && counts_as_unread != true

/** What was said in a call. The chat list never shows it. */
internal val Message.transcript get() = service_message?.grid_transcript != null

internal fun ChatRow.with(newest: Long? = this.newest, heldFrom: Long? = this.heldFrom) = ChatRow(id, person, parent, space, date, newest, heldFrom, content)

internal val Bucket.kind get() = when (this) { Bucket.Account -> 0; is Bucket.Space -> 1; is Bucket.Chat -> 2 }
internal val Bucket.number get() = when (this) { Bucket.Account -> 0L; is Bucket.Space -> id; is Bucket.Chat -> id }
internal fun PositionRow.bucket() = when (kind) { 0 -> Bucket.Account; 1 -> Bucket.Space(id); else -> Bucket.Chat(id) }
