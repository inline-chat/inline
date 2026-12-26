package chat.inline.fixtures

import chat.inline.core.engine.Pipe
import chat.inline.core.engine.Transport
import chat.inline.protocol.*
import java.io.IOException
import kotlinx.coroutines.channels.Channel

/**
 * Inline's server, as far as the app uses it, inside the process: one account and its chats, numbered changes, and the
 * same messages on the connection. The tests break it on purpose; the demo build shows it.
 */
class PretendServer(val me: User = person(1, "You"), private val clock: () -> Long = System::currentTimeMillis) : Transport {
    private inner class Room(var chat: Chat, var dialog: Dialog) {
        val messages = java.util.TreeMap<Long, Message>()
        /** Milliseconds. What the server tells of a message is rounded to a second, up or down. */
        val written = HashMap<Long, Long>()
        val changes = ArrayList<Update>()
        var lastId = 0L
        /** Every new line is what the lists show, except those of a transcript. */
        private var newest: Long? = null
        fun add(message: Message, at: Long = clock()) { messages[message.id] = message; written[message.id] = at; if (message.service_message?.grid_transcript == null) newest = message.id }
        /** After something was deleted, lines that nobody has to read are passed over. */
        fun findNewest() { newest = messages.values.lastOrNull { it.service_message == null || it.counts_as_unread == true }?.id }
        fun now() = chat.copy(seq = changes.size, last_msg_id = newest)
        fun change(update: Update): Update = update.copy(seq = changes.size + 1, date = seconds()).also { changes += it; changedAt = seconds() }
        var changedAt = 0L
        /** The account has a dialog for it. Without one the list doesn't name it. */
        var met = true
        fun count() { dialog = dialog.copy(unread_count = messages.tailMap(dialog.read_max_id ?: 0, false).values.count { !it.out_ && it.counts_as_unread != false }) }
    }

    private val rooms = LinkedHashMap<Long, Room>()
    private val users = LinkedHashMap<Long, User>().also { it[me.id] = me }
    private val account = ArrayList<Update>()
    private val sent = HashMap<Long, Pair<Long, Long>>()
    private val pipes = LinkedHashSet<Line>()

    // ---- what a test can break ----
    @Volatile var reachable = true
    /** False: changes happen, and nobody hears of them. */
    @Volatile var pushing = true
    /** The server takes the call, and the connection ends before the answer. */
    @Volatile var loseAnswerTo: Method? = null
    /** More changes than this can't be had one by one. */
    @Volatile var longest = 1_000
    /** Answers take a while, each its own: what they say was true when the call came. Pushes don't wait for them. */
    var later: (answer: () -> Unit) -> Unit = { it() }
    var refuse: (RpcCall) -> RpcError.Code? = { null }
    val calls = ArrayList<Method>()
    /** Right after a connection was opened, before anything is asked on it. */
    var onOpen: () -> Unit = {}
    /** The account sent a message: its chat and text. */
    var onSent: (chat: Long, text: String) -> Unit = { _, _ -> }

    private fun seconds() = clock() / 1000
    private fun rounded() = Math.round(clock() / 1000.0)

    // ---- the account's world ----

    /** With [open] false it is one that the account may read and never opened. */
    fun chat(id: Long, title: String, with: User? = null, space: Long? = null, parent: Long? = null, open: Boolean = true) = synchronized(this) {
        with?.let { users[it.id] = it }
        val peer = if (with != null) Peer(user = PeerUser(with.id)) else Peer(chat = PeerChat(id))
        rooms[id] = Room(Chat(id = id, title = title, peer_id = peer, date = seconds(), space_id = space, parent_chat_id = parent), Dialog(peer = peer, chat_id = id, open_ = if (open) true else null, unread_count = 0)).also { it.met = open }
    }
    fun person(user: User) = synchronized(this) { users[user.id] = user }

    fun post(chat: Long, from: Long, text: String, blocks: BlockContent? = null, date: Long? = null): Message = synchronized(this) {
        val room = rooms.getValue(chat); val id = ++room.lastId
        val message = Message(id = id, from_id = from, peer_id = room.chat.peer_id, chat_id = chat, message = text, block_content = blocks, out_ = from == me.id, date = date ?: rounded(), rev = 1)
        room.add(message, date?.times(1000) ?: clock())
        room.count(); val change = room.change(Update(new_message = UpdateNewMessage(message)))
        // A direct chat opens for whoever is written to, and that is said first. A thread only opens for the people a message is for.
        if (from != me.id && room.chat.peer_id?.user != null && room.dialog.open_ != true) push(open(room, true))
        push(change)
        message
    }

    /** A line about the chat itself, which nobody has to read. */
    fun note(chat: Long, text: String) = line(chat, me.id, text, MessageService(thread_backlink = MessageServiceThreadBacklink()))
    /** What someone said in a call. */
    fun said(chat: Long, from: Long, text: String) = line(chat, from, text, MessageService(grid_transcript = MessageServiceGridTranscript(run_id = "1")))
    private fun line(chat: Long, from: Long, text: String, kind: MessageService) = synchronized(this) {
        val room = rooms.getValue(chat); val id = ++room.lastId
        val message = Message(id = id, from_id = from, peer_id = room.chat.peer_id, chat_id = chat, message = text, out_ = from == me.id, service_message = kind, counts_as_unread = false, date = rounded(), rev = 1)
        room.add(message)
        push(room.change(Update(new_message = UpdateNewMessage(message))))
    }

    /** Many messages from before the app looked: they have no changes to read one by one. */
    fun history(chat: Long, messages: List<Triple<Long, String, BlockContent?>>, from: Long, every: Long) = synchronized(this) {
        val room = rooms.getValue(chat)
        messages.forEachIndexed { i, (who, text, blocks) ->
            val id = ++room.lastId
            room.add(Message(id = id, from_id = who, peer_id = room.chat.peer_id, chat_id = chat, message = text, block_content = blocks, out_ = who == me.id, date = from + i * every, rev = 1), (from + i * every) * 1000)
        }
    }

    fun edit(chat: Long, id: Long, text: String, blocks: BlockContent? = null) = synchronized(this) {
        val room = rooms.getValue(chat); val old = room.messages[id] ?: return@synchronized
        val new = old.copy(message = text, block_content = blocks, rev = (old.rev ?: 0) + 1); room.messages[id] = new
        push(room.change(Update(edit_message = UpdateEditMessage(new))))
    }

    /** Has no number: whoever isn't connected never hears of it. */
    fun react(chat: Long, id: Long, who: Long, emoji: String) = synchronized(this) {
        val room = rooms.getValue(chat); val old = room.messages[id] ?: return@synchronized
        val reaction = Reaction(emoji = emoji, user_id = who, message_id = id, chat_id = chat, date = seconds()); val there = old.reactions?.reactions.orEmpty()
        val again = there.any { it.user_id == who && it.emoji == emoji }
        room.messages[id] = old.copy(reactions = MessageReactions(if (again) there.filterNot { it.user_id == who && it.emoji == emoji } else there + reaction).takeIf { it.reactions.isNotEmpty() })
        push(if (again) Update(delete_reaction = UpdateDeleteReaction(emoji = emoji, chat_id = chat, message_id = id, user_id = who)) else Update(update_reaction = UpdateReaction(reaction)))
    }

    fun delete(chat: Long, vararg ids: Long) = synchronized(this) {
        val room = rooms.getValue(chat); ids.forEach { room.messages -= it }; room.findNewest(); room.count()
        push(room.change(Update(delete_messages = UpdateDeleteMessages(ids.toList(), room.chat.peer_id))))
    }

    /** Everything up to now is gone, or what is older than [before]. */
    fun clear(chat: Long, before: Long? = null) = synchronized(this) {
        val room = rooms.getValue(chat); room.messages.keys.removeAll { before == null || room.written.getValue(it) < before * 1000 }; room.findNewest(); room.count()
        push(room.change(Update(clear_chat_history = UpdateClearChatHistory(peer_id = room.chat.peer_id, before_date = before))))
    }

    fun rename(chat: Long, title: String) = synchronized(this) { val room = rooms.getValue(chat); room.chat = room.chat.copy(title = title); push(room.change(Update(chat_info = UpdateChatInfo(chat, title = title)))) }

    /** Someone else came into the chat. The number is one of the chat's, but it could be one of the account's as well. */
    fun joinedBy(chat: Long, who: Long) = synchronized(this) { push(rooms.getValue(chat).change(Update(participant_add = UpdateChatParticipantAdd(chat, ChatParticipant(user_id = who))))) }

    /** A direct chat was opened for both people in it, by the call that says so to them. If it was there already, that has no number. */
    fun announce(chat: Long, made: Boolean = true) = synchronized(this) {
        val room = rooms.getValue(chat); room.met = true; room.dialog = room.dialog.copy(open_ = true)
        val update = Update(new_chat = UpdateNewChat(room.now(), users[room.chat.peer_id?.user?.user_id])); push(if (made) room.change(update) else update)
    }

    /** An agent in the chat says what it does. */
    fun agentState(chat: Long) = synchronized(this) { val room = rooms.getValue(chat); push(room.change(Update(agent_session_state = UpdateAgentSessionState(AgentSession(id = 1, peer_id = room.chat.peer_id))))) }

    /** The account did something on another device. */
    fun readElsewhere(chat: Long, upTo: Long? = null) = synchronized(this) { read(rooms.getValue(chat), upTo ?: rooms.getValue(chat).lastId)?.let { push(it) } }
    fun openElsewhere(chat: Long, open: Boolean = true) = synchronized(this) { rooms[chat]?.let { push(open(it, open)) } }

    private fun read(room: Room, upTo: Long): Update? {
        if (upTo <= (room.dialog.read_max_id ?: 0)) return null
        room.dialog = room.dialog.copy(read_max_id = upTo); room.count()
        return changeAccount(Update(update_read_max_id = UpdateReadMaxId(room.chat.peer_id, upTo, room.dialog.unread_count ?: 0)))
    }
    fun archiveElsewhere(chat: Long, archived: Boolean = true) = synchronized(this) { val room = rooms.getValue(chat); room.dialog = room.dialog.copy(archived = archived); push(changeAccount(Update(dialog_archived = UpdateDialogArchived(room.chat.peer_id, archived)))) }

    /** Closing is told in the same way. */
    private fun open(room: Room, open: Boolean): Update { room.met = true; room.dialog = room.dialog.copy(open_ = open, archived = if (open) false else room.dialog.archived); return changeAccount(Update(chat_open = UpdateChatOpen(room.now(), room.dialog))) }

    /** We were removed from the chat: it is no longer ours to read. */
    fun removeFrom(chat: Long, exceptFrom: Long? = null) = synchronized(this) { val kept = exceptFrom?.let { rooms[it] }; left[chat] = leave(chat); kept?.let { rooms[it.chat.id] = it }; push(changeAccount(Update(user_removed_from_chat = UpdateUserRemovedFromChat(chat)))) }
    private val left = HashMap<Long, List<Room>>()
    private fun leave(chat: Long): List<Room> = rooms.values.filter { it.chat.parent_chat_id == chat }.flatMap { leave(it.chat.id) } + listOfNotNull(rooms.remove(chat))

    /** We were removed some time ago. The threads in it are ours again too, and nobody says so. */
    fun addAgain(chat: Long) = synchronized(this) { left.remove(chat)!!.forEach { rooms[it.chat.id] = it }; push(changeAccount(Update(user_added_to_chat = UpdateUserAddedToChat(chat)))) }

    /** The chat became ours. */
    fun add(chat: Long) = synchronized(this) { push(changeAccount(Update(user_added_to_chat = UpdateUserAddedToChat(chat)))) }

    /** We were removed and added again right after. */
    fun removeAndAdd(chat: Long) = synchronized(this) {
        push(changeAccount(Update(user_removed_from_chat = UpdateUserRemovedFromChat(chat)))); push(changeAccount(Update(user_added_to_chat = UpdateUserAddedToChat(chat))))
    }

    /** Someone took us out of a thread that is in a chat of others, and we see it no more. What the account hears doesn't say that. The threads in it can still be ours. */
    fun takeOut(thread: Long) = synchronized(this) {
        val room = rooms.remove(thread)!!; left[thread] = listOf(room); tellRights(thread)
        push(room.change(Update(participant_delete = UpdateChatParticipantDelete(thread, me.id))))
    }
    /** What we may do in a thread and in all that are in it. The account keeps that. It is only said at once when all of them are ours. */
    private fun tellRights(thread: Long) {
        fun under(chat: Long): List<Long> = rooms.values.filter { it.chat.parent_chat_id == chat }.map { it.chat.id }.flatMap { listOf(it) + under(it) }
        val of = listOf(thread) + under(thread); val updates = of.map { changeAccount(Update(chat_permissions = UpdateChatPermissions(it))) }
        if (of.all { it in rooms }) push(*updates.toTypedArray())
    }
    fun putBack(thread: Long) = synchronized(this) {
        val room = left.remove(thread)!!.single(); rooms[thread] = room; room.change(Update(participant_add = UpdateChatParticipantAdd(thread, ChatParticipant(user_id = me.id))))
        push(Update(chat_has_new_updates = UpdateChatHasNewUpdates(thread, peer_id = room.chat.peer_id, update_seq = room.changes.size))); tellRights(thread)
    }

    /** Nobody who isn't connected hears of that. */
    fun deleteThread(chat: Long) = synchronized(this) { val room = rooms.getValue(chat); leave(chat); push(room.change(Update(delete_chat = UpdateDeleteChat(room.chat.peer_id)))) }

    /** To another space, or home. Only those who are connected hear that the threads in it go along. */
    fun move(chat: Long, space: Long?) = synchronized(this) {
        val room = rooms.getValue(chat); room.chat = room.chat.copy(space_id = space); push(room.change(Update(chat_moved = UpdateChatMoved(room.now()))))
        fun under(id: Long): List<Room> = rooms.values.filter { it.chat.parent_chat_id == id }.flatMap { listOf(it) + under(it.chat.id) }
        for (thread in under(chat)) { thread.chat = thread.chat.copy(space_id = space); push(Update(chat_moved = UpdateChatMoved(thread.now()))) }
    }

    /** The chats go with it, and the server doesn't name them. */
    fun deleteSpace(space: Long) = synchronized(this) {
        rooms.values.filter { it.chat.space_id == space }.forEach { rooms -= it.chat.id }
        push(changeAccount(Update(space_member_delete = UpdateSpaceMemberDelete(space, me.id))))
    }

    private fun changeAccount(update: Update) = update.copy(seq = account.size + 1, date = seconds()).also { account += it }

    /** What is pushed leaves out what the server would have to look up. */
    private fun push(vararg updates: Update) {
        fun short(message: Message?) = message?.copy(reactions = null, attachments = null)
        val short = updates.map { it.copy(new_message = it.new_message?.let { m -> m.copy(message = short(m.message)) }, edit_message = it.edit_message?.let { m -> m.copy(message = short(m.message)) }) }
        if (pushing) pipes.forEach { it.give(ServerProtocolMessage(message = ServerMessage(update = UpdatesPayload(short)))) }
    }

    fun names(ids: Set<Long>) = synchronized(this) { ids.associateWith { users[it]?.first_name } }
    fun messages(chat: Long) = synchronized(this) { rooms.getValue(chat).messages.values.map { it.id to it.message } }
    fun reactions(chat: Long) = synchronized(this) { rooms.getValue(chat).messages.values.associate { it.id to it.reactions?.reactions.orEmpty().map { r -> r.user_id to r.emoji }.toSet() } }
    /** What the lists show of it. */
    fun newest(chat: Long) = synchronized(this) { rooms.getValue(chat).now().last_msg_id }
    /** The chats that belong in the main list. */
    fun kept() = synchronized(this) { rooms.values.filter { it.met && it.dialog.open_ == true && it.dialog.archived != true }.map { it.chat.id }.toSet() }
    /** Every chat that is ours. */
    fun ours() = synchronized(this) { rooms.keys.toSet() }
    fun title(chat: Long) = synchronized(this) { rooms.getValue(chat).chat.title }
    fun unread(chat: Long) = synchronized(this) { rooms.getValue(chat).dialog.unread_count }
    fun disconnect() = synchronized(this) { pipes.toList().forEach { it.close() } }
    fun revoke() = synchronized(this) { pipes.toList().forEach { it.give(ServerProtocolMessage(connection_error = ConnectionError(ConnectionError.Reason.SESSION_REVOKED))); it.close() } }

    /** Our other devices hear of a chat that was read under the name it was read under here. */
    var readAs: InputPeer? = null
        private set

    // ---- the connection ----

    override suspend fun open(): Pipe { if (!reachable) throw IOException("unreachable"); return Line().also { synchronized(this) { pipes += it } } }

    private inner class Line : Pipe {
        override val incoming = Channel<ServerProtocolMessage>(Channel.UNLIMITED)
        fun give(message: ServerProtocolMessage) { incoming.trySend(message) }
        override fun close() { synchronized(this@PretendServer) { pipes -= this }; incoming.close() }
        override fun send(message: ClientMessage): Boolean = synchronized(this@PretendServer) {
            if (this !in pipes) return false
            message.connection_init?.let { give(ServerProtocolMessage(connection_open = ConnectionOpen())); onOpen() }
            message.ping?.let { give(ServerProtocolMessage(pong = Pong(it.nonce))) }
            message.rpc_call?.let { call ->
                calls += call.method
                val no = refuse(call) ?: RpcError.Code.BAD_REQUEST.takeIf { call.getUsers?.user_ids?.let { ids -> ids.size !in 1..50 || ids.any { it <= 0 } } == true }
                // Through bytes and back, so that nothing works here that doesn't on a real connection.
                val answer = if (no != null) null else answer(this, RpcCall.ADAPTER.decode(call.encode()))
                if (loseAnswerTo == call.method) { loseAnswerTo = null; close(); return@let }
                val reply = (if (answer != null) ServerProtocolMessage(rpc_result = RpcResult.ADAPTER.decode(answer.copy(req_msg_id = message.id).encode()))
                    else ServerProtocolMessage(rpc_error = RpcError(message.id, no ?: RpcError.Code.CHAT_ID_INVALID, "no")))
                later { give(reply) }
            }
            true
        }
    }

    private fun Room.with() = chat.peer_id?.user?.user_id
    private fun named(ids: List<Long?>) = ids.toSet().mapNotNull(users::get)
    private fun room(peer: InputPeer?) = peer?.chat?.let { rooms[it.chat_id] } ?: peer?.user?.let { u -> rooms.values.find { it.chat.peer_id?.user?.user_id == u.user_id } }

    private fun answer(line: Line, call: RpcCall): RpcResult? = when (call.method) {
        Method.GET_ME -> RpcResult(getMe = GetMeResult(me))
        Method.GET_UPDATES_STATE -> {
            call.getUpdatesState!!.date?.let { since ->
                rooms.values.filter { it.changedAt >= since }.forEach { line.give(ServerProtocolMessage(message = ServerMessage(update = UpdatesPayload(listOf(Update(chat_has_new_updates = UpdateChatHasNewUpdates(it.chat.id, peer_id = it.chat.peer_id, update_seq = it.changes.size))))))) }
            }
            RpcResult(getUpdatesState = GetUpdatesStateResult(date = seconds(), seq = account.size))
        }
        Method.GET_CHATS -> {
            // The real one doesn't name chats without a dialog either, when it is asked for pages. Of the people it names only those that the list shows.
            val input = call.getChats!!; val all = rooms.values.filter { it.met && it.chat.id > (input.offset?.chat_id ?: 0) }.sortedBy { it.chat.id }; val page = all.take(input.limit ?: all.size)
            RpcResult(getChats = GetChatsResult(page.map { it.dialog }, page.map { it.now() }, emptyList(), named(page.flatMap { listOf(it.now().last_msg_id?.let(it.messages::get)?.from_id, it.with()) }), page.mapNotNull { it.messages[it.now().last_msg_id ?: 0]?.copy(attachments = null) }, next_offset = if (page.size < all.size) ChatListOffset(page.last().chat.id) else null))
        }
        Method.GET_CHAT -> room(call.getChat!!.peer_id)?.let { it.met = true; RpcResult(getChat = GetChatResult(chat = it.now(), dialog = it.dialog, messages = if (call.getChat!!.include_recent_messages) it.messages.values.toList().takeLast(100).reversed() else emptyList(), user = users[it.with()])) }
        Method.GET_CHAT_HISTORY -> {
            val input = call.getChatHistory!!
            room(input.peer_id)?.let { RpcResult(getChatHistory = GetChatHistoryResult(it.messages.headMap(input.before_id ?: Long.MAX_VALUE).values.toList().takeLast(input.limit ?: 50).reversed(), seq = it.changes.size.toLong())) }
        }
        Method.GET_UPDATES -> {
            val input = call.getUpdates!!
            val account = input.bucket?.user != null; val room = room(input.bucket?.chat?.peer_id)
            (if (account) this.account else room?.changes)?.let {
                val missing = it.drop(input.start_seq.toInt()); val page = missing.take(100).map { update -> update.now() }
                // Whatever the changes are about comes with them as it is now, not as it was then.
                val about = if (account) page.mapNotNull { it.about() } else listOfNotNull(room, room?.chat?.parent_chat_id?.let { rooms[it] })
                val beside = if (page.isEmpty()) null else UpdateSidecars(users = named(about.map { it.with() } + page.map { update -> (update.new_message?.message ?: update.edit_message?.message)?.from_id }).map { it.copy(min = true) }, chats = about.map { it.now() }, dialogs = about.filter { it.met }.map { it.dialog })
                RpcResult(getUpdates = if (missing.size > longest) GetUpdatesResult(seq = it.size.toLong(), result_type = GetUpdatesResult.ResultType.RESULT_TYPE_TOO_LONG)
                    else GetUpdatesResult(updates = page, seq = input.start_seq + page.size, final_ = page.size == missing.size, result_type = if (page.isEmpty()) GetUpdatesResult.ResultType.RESULT_TYPE_EMPTY else GetUpdatesResult.ResultType.RESULT_TYPE_SLICE, sidecars = beside))
            }
        }
        Method.GET_USERS -> RpcResult(getUsers = GetUsersResult(named(call.getUsers!!.user_ids).map { it.copy(min = true) }))
        Method.SEND_MESSAGE -> {
            val input = call.sendMessage!!; val room = room(input.peer_id); var made: Update? = null
            room?.let {
                val number = input.random_id!!
                // The message is what it knows the number by: once that is deleted, the same one is new again.
                sent[number]?.let { (_, id) -> if (id !in room.messages) sent -= number }
                val (_, id) = sent.getOrPut(number) {
                    val id = ++room.lastId
                    val message = Message(id = id, from_id = me.id, peer_id = room.chat.peer_id, chat_id = room.chat.id, message = input.message, reply_to_msg_id = input.reply_to_msg_id, out_ = true, date = rounded(), rev = 1)
                    room.add(message); made = room.change(Update(new_message = UpdateNewMessage(message))); onSent(room.chat.id, input.message.orEmpty()); room.chat.id to id
                }
                // Asked again, the server only says which message it was.
                RpcResult(sendMessage = SendMessageResult(listOfNotNull(Update(update_message_id = UpdateMessageId(id, number)), made)))
            }
        }
        Method.GET_MESSAGES -> { val input = call.getMessages!!; room(input.peer_id)?.let { RpcResult(getMessages = GetMessagesResult(input.message_ids.mapNotNull { id -> it.messages[id] }, seq = it.changes.size.toLong())) } }
        Method.READ_MESSAGES -> {
            val input = call.readMessages!!; readAs = input.peer_id
            room(input.peer_id)?.let { room -> RpcResult(readMessages = ReadMessagesResult(listOfNotNull(read(room, input.max_id ?: room.lastId)))) }
        }
        else -> null
    }

    /** A change that is read later has the message as it is then. One of a message that is gone is only a number. */
    private fun Update.now(): Update {
        val message = new_message?.message ?: edit_message?.message ?: return this
        val now = rooms[message.chat_id]?.messages?.get(message.id) ?: return Update(seq = seq, date = date, chat_skip_pts = UpdateChatSkipPts(message.chat_id))
        return if (new_message != null) copy(new_message = UpdateNewMessage(now)) else copy(edit_message = UpdateEditMessage(now))
    }

    private fun Update.about(): Room? = rooms[chat_open?.chat?.id ?: user_added_to_chat?.chat_id ?: chat_permissions?.chat_id ?: update_read_max_id?.peer_id?.let { peer -> peer.chat?.chat_id ?: rooms.values.find { it.chat.peer_id == peer }?.chat?.id }]
}

fun person(id: Long, name: String) = User(id = id, first_name = name)
