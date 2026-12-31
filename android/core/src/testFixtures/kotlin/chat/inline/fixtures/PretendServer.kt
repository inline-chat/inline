package chat.inline.fixtures

import chat.inline.core.engine.Pipe
import chat.inline.core.engine.Transport
import chat.inline.protocol.*
import java.io.IOException
import kotlinx.coroutines.channels.Channel
import okio.ByteString
import okio.ByteString.Companion.encodeUtf8
import okio.ByteString.Companion.toByteString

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
        /** Who has seen to a message, by message and person. */
        val acks = HashMap<Long, HashMap<Long, MessageAck>>()
        /** The one that was pinned last first. */
        var pins = emptyList<Long>()
        /** Unread ones that mention the person or answer them, and their own that someone reacted to. */
        val mentions = java.util.TreeSet<Long>(); val reactions = java.util.TreeSet<Long>()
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
    private val spaces = LinkedHashMap<Long, Space>()
    private val account = ArrayList<Update>()
    private val sent = HashMap<Long, Pair<Long, Long>>()
    private val pipes = LinkedHashSet<Line>()

    // ---- what a test can break ----
    @Volatile var reachable = true
    /** False: changes happen, and nobody hears of them. */
    @Volatile var pushing = true
    /** The server takes the call, and the connection ends before the answer. */
    @Volatile var loseAnswerTo: Method? = null
    /** The connection ends before the server hears of the call. */
    @Volatile var dropCall: Method? = null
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
    fun space(id: Long, name: String) = synchronized(this) { spaces[id] = Space(id = id, name = name, seq = 0) }
    /** How the chat is before anyone looks. */
    fun set(chat: Long, info: (Chat) -> Chat = { it }, dialog: (Dialog) -> Dialog = { it }) = synchronized(this) { val room = rooms.getValue(chat); room.chat = info(room.chat); room.dialog = dialog(room.dialog); room.count(); if (room.dialog.open_ != null || room.dialog.archived != null) room.met = true }
    /** Puts something on a message that the made-up ones don't have. */
    fun change(chat: Long, id: Long, how: (Message) -> Message) = synchronized(this) { val room = rooms.getValue(chat); room.messages[id] = how(room.messages.getValue(id)) }
    /** Someone types, or stopped. */
    fun types(chat: Long, who: Long, on: Boolean = true) = synchronized(this) { push(Update(update_compose_action = UpdateComposeAction(who, rooms.getValue(chat).chat.peer_id, if (on) UpdateComposeAction.ComposeAction.TYPING else UpdateComposeAction.ComposeAction.NONE))) }
    /** What the account told the others last. */
    var typing: UpdateComposeAction.ComposeAction? = null
        private set

    /** [how]: what else there is to say about it. */
    fun post(chat: Long, from: Long, text: String, blocks: BlockContent? = null, date: Long? = null, how: (Message) -> Message = { it }): Message = synchronized(this) {
        val room = rooms.getValue(chat); val id = ++room.lastId
        val message = how(Message(id = id, from_id = from, peer_id = room.chat.peer_id, chat_id = chat, message = text, block_content = blocks, out_ = from == me.id, date = date ?: rounded(), rev = 1))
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

    private fun ack(room: Room, id: Long, who: Long, on: Boolean): Update {
        val new = MessageAck(id, who, room.changes.size + 1L, !on); room.acks.getOrPut(id, ::HashMap)[who] = new
        return room.change(Update(acknowledgement = ChatAcknowledgement(room.chat.id, who, id, users[who]?.copy(min = true), room.chat.peer_id, new.revision, !on, new)))
    }
    /** Someone has seen to a message, or takes that back. */
    fun ack(chat: Long, id: Long, who: Long, on: Boolean = true) = synchronized(this) { push(ack(rooms.getValue(chat), id, who, on)) }
    /** The same from before anyone looked. */
    fun acked(chat: Long, id: Long, vararg who: Long) = synchronized(this) { val room = rooms.getValue(chat); who.forEach { room.acks.getOrPut(id, ::HashMap)[it] = MessageAck(id, it, room.changes.size.toLong()) } }
    fun acks(chat: Long, id: Long): Set<Long> = synchronized(this) { rooms.getValue(chat).acks[id].orEmpty().filterValues { !it.cleared }.keys }
    private fun acks(room: Room, messages: List<Message>): MessageAcks { val all = messages.flatMap { room.acks[it.id]?.values.orEmpty() }; return MessageAcks(all, named(all.map { it.user_id }.distinct()).map { it.copy(min = true) }) }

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

    private fun pinMessage(room: Room, id: Long, on: Boolean): Update { room.pins = (if (on) listOf(id) else emptyList()) + room.pins.filterNot { it == id }; return room.change(Update(pinned_messages = UpdatePinnedMessages(room.chat.peer_id, room.pins))) }
    fun pinMessage(chat: Long, id: Long, on: Boolean = true) = synchronized(this) { push(pinMessage(rooms.getValue(chat), id, on)) }

    private fun forward(from: Room, old: Message, to: Room): Update {
        val message = Message(id = ++to.lastId, from_id = me.id, peer_id = to.chat.peer_id, chat_id = to.chat.id, message = old.message, entities = old.entities, media = old.media, block_content = old.block_content, fwd_from = MessageFwdHeader(from.chat.peer_id, old.from_id, old.id), out_ = true, date = rounded(), rev = 1)
        to.add(message); return to.change(Update(new_message = UpdateNewMessage(message)))
    }
    /** The person did it on another device. */
    fun forward(chat: Long, id: Long, to: Long) = synchronized(this) { val from = rooms.getValue(chat); push(forward(from, from.messages.getValue(id), rooms.getValue(to))) }

    /** The preview of a link comes some time after its message, and [preview] null takes it away. */
    fun attach(chat: Long, id: Long, preview: UrlPreview?) = synchronized(this) {
        val room = rooms.getValue(chat); val one = MessageAttachment(id = id, url_preview = preview); room.messages[id] = room.messages.getValue(id).let { it.copy(attachments = MessageAttachments(it.attachments?.attachments.orEmpty().filterNot { old -> old.id == id } + listOfNotNull(one.takeIf { preview != null }))) }
        push(room.change(Update(message_attachment = UpdateMessageAttachment(one, id, room.chat.peer_id, chat))))
    }

    /** What the person wants to hear of. */
    var notifying = NotificationSettings(mode = NotificationSettings.Mode.MODE_ALL, reactions = true)
    fun notifyElsewhere(how: NotificationSettings) = synchronized(this) { notifying = how; push(changeAccount(Update(update_user_settings = UpdateUserSettings(UserSettings(notification_settings = how))))) }
    /** It has a way to wake a phone. */
    var pushes = false
    /** How the phone said that it can be woken. */
    var device: RegisterDeviceInput? = null

    private val agents = HashMap<Long, AgentSession>()
    /** An agent works in the chat, or does something else than before. */
    /** This message is meant for the person, or with [reaction] it is theirs and someone reacted to it. */
    fun means(chat: Long, id: Long, reaction: Boolean = false) = synchronized(this) { val room = rooms.getValue(chat); (if (reaction) room.reactions else room.mentions) += id; push(meant(room, if (reaction) emptyList() else listOf(id), if (reaction) listOf(id) else emptyList())) }
    private fun meant(room: Room, mentions: List<Long> = emptyList(), reactions: List<Long> = emptyList(), gone: Collection<Long> = emptyList()): Update {
        room.dialog = room.dialog.copy(unread_mentions_count = room.mentions.size, unread_reactions_count = room.reactions.size)
        return changeAccount(Update(unread_activity = UpdateUnreadActivity(room.chat.peer_id, room.mentions.size, room.reactions.size, mentions, reactions, gone.toList())))
    }

    /** How the bots are set, by chat. */
    val settings = HashMap<Long, BotChatSettingsDocument>()
    /** What a bot says when one of its settings is changed. By itself it takes the new value. */
    var onSet: (chat: Long, item: String, value: BotChatSettingsValue?) -> BotChatSettingsResponse? = { _, _, _ -> null }
    private fun set(chat: Long, input: InvokeBotChatSettingsItemInput): BotChatSettingsResponse {
        val now = settings.getValue(chat); if (input.document_revision != now.revision) return BotChatSettingsResponse(problem = BotChatSettingsProblem(BotChatSettingsProblem.Code.STALE, "changed", now))
        onSet(chat, input.item_id, input.value_)?.let { return it }
        val new = now.copy(revision = "${now.revision}+", sections = now.sections.map { part -> part.copy(items = part.items.map { one -> if (one.id != input.item_id) one else one.copy(toggle = one.toggle?.copy(value_ = input.value_?.bool_value == true), select = one.select?.copy(value_ = input.value_?.string_value.orEmpty()), folder = one.folder?.copy(value_ = input.value_?.string_value.orEmpty())) }) })
        settings[chat] = new; return BotChatSettingsResponse(document = new)
    }
    /** Of the spaces: whether the person looks after them. */
    val leads = HashSet<Long>()

    fun works(chat: Long, bot: Long, state: AgentRunState, id: Long = 1) = synchronized(this) {
        val room = rooms.getValue(chat); val one = AgentSession(id = id, peer_id = room.chat.peer_id, bot_user_id = bot, state = AgentSessionState(run_state = state, revision = (agents[id]?.state?.revision ?: 0) + 1)); agents[id] = one
        push(room.change(Update(agent_session_state = UpdateAgentSessionState(one))))
    }
    var onStop: (AgentSession) -> Unit = {}
    /** What someone's bot says when its button is pressed. */
    var onPress: (Message, String) -> MessageActionResponseUi? = { _, _ -> null }
    private var pressed = 0L

    /** An agent in the chat says what it does. */
    fun agentState(chat: Long) = synchronized(this) { val room = rooms.getValue(chat); push(room.change(Update(agent_session_state = UpdateAgentSessionState(AgentSession(id = 1, peer_id = room.chat.peer_id))))) }

    /** The account did something on another device. */
    fun readElsewhere(chat: Long, upTo: Long? = null) = synchronized(this) { read(rooms.getValue(chat), upTo ?: rooms.getValue(chat).lastId)?.let { push(it) } }
    fun openElsewhere(chat: Long, open: Boolean = true) = synchronized(this) { rooms[chat]?.let { push(open(it, open)) } }

    private fun read(room: Room, upTo: Long): Update? {
        val marked = room.dialog.unread_mark == true; room.dialog = room.dialog.copy(unread_mark = false)
        if (upTo <= (room.dialog.read_max_id ?: 0)) return if (marked) mark(room, false) else null
        room.dialog = room.dialog.copy(read_max_id = upTo); room.count()
        return changeAccount(Update(update_read_max_id = UpdateReadMaxId(room.chat.peer_id, upTo, room.dialog.unread_count ?: 0)))
    }
    /** It is among the account's changes, but the live copy has no number. */
    private fun mark(room: Room, unread: Boolean): Update { room.dialog = room.dialog.copy(unread_mark = unread); return changeAccount(Update(mark_as_unread = UpdateMarkAsUnread(room.chat.peer_id, unread))).copy(seq = null) }
    fun archiveElsewhere(chat: Long, archived: Boolean = true) = synchronized(this) { val room = rooms.getValue(chat); room.dialog = room.dialog.copy(archived = archived); push(changeAccount(Update(dialog_archived = UpdateDialogArchived(room.chat.peer_id, archived)))) }

    /** Closing is told in the same way. */
    private fun open(room: Room, open: Boolean): Update { room.met = true; room.dialog = room.dialog.copy(open_ = open, archived = if (open) false else room.dialog.archived); return told(room) }
    private fun told(room: Room) = changeAccount(Update(chat_open = UpdateChatOpen(room.now(), room.dialog)))
    fun pinElsewhere(chat: Long, pinned: Boolean = true) = synchronized(this) { rooms[chat]?.let { pin(it, pinned); push(told(it)) } }
    private fun pin(room: Room, pinned: Boolean) { room.met = true; room.dialog = if (pinned) room.dialog.copy(pinned = true, open_ = true, archived = false, pinned_order = "a%09d".format(room.chat.id)) else room.dialog.copy(pinned = false) }
    fun muteElsewhere(chat: Long, muted: Boolean = true) = synchronized(this) { push(mute(rooms.getValue(chat), DialogNotificationSettings(DialogNotificationSettings.Mode.MODE_NONE).takeIf { muted })) }
    private fun mute(room: Room, setting: DialogNotificationSettings?): Update { room.dialog = room.dialog.copy(notification_settings = setting); return changeAccount(Update(dialog_notification_settings = UpdateDialogNotificationSettings(room.chat.peer_id, setting))) }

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
    fun emoji(chat: Long) = synchronized(this) { rooms.getValue(chat).chat.emoji }
    fun unread(chat: Long) = synchronized(this) { rooms.getValue(chat).dialog.unread_count }
    fun dialog(chat: Long) = synchronized(this) { rooms.getValue(chat).dialog }
    fun chatIds() = synchronized(this) { rooms.keys.toList() }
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
                if (dropCall == call.method) { dropCall = null; close(); return@let }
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

    // ---- files ----

    /** The server looks at a file when it has all of it. */
    var wontHave: (CreateUploadInput) -> Boolean = { false }
    /** What was brought here, by the name the server gave it. */
    val files = HashMap<String, ByteArray>()
    private val loads = LinkedHashMap<ByteString, Load>()
    private val media = HashMap<Long, MessageMedia>()

    private inner class Load(val input: CreateUploadInput, number: Int) {
        val id = "upload-$number".encodeUtf8(); val name = "INP$number"; val parts = ((input.byte_count + PART - 1) / PART).toInt()
        private val bytes = ByteArray(input.byte_count.toInt()); private val here = java.util.BitSet()
        var complete: UploadComplete? = null
        fun had() = (0 until parts).filter { part -> val from = part * PART / GRAIN; val until = (minOf((part + 1L) * PART, bytes.size.toLong()) + GRAIN - 1).toInt() / GRAIN; here.nextClearBit(from) >= until }
        fun take(piece: SaveUploadPartInput): Boolean {
            val offset = piece.offset ?: 0; val at = piece.part_index * PART + offset; val end = at + piece.data_.size; val whole = minOf((piece.part_index + 1) * PART, bytes.size)
            if (complete != null || offset % GRAIN != 0 || end > whole || end != whole && piece.data_.size % GRAIN != 0) return false
            piece.data_.toByteArray().copyInto(bytes, at); here.set(at / GRAIN, (end + GRAIN - 1) / GRAIN); return true
        }
        fun finish(): UploadComplete = complete ?: run {
            check(input.sha256.size == 0 || bytes.toByteString().sha256() == input.sha256) { "other bytes" }
            files[name] = bytes; val number = 9_000L + files.size; val at = "https://$MADE_UP_PICTURES/file/$name"; val date = seconds()
            fun photo(name: String, at: String, w: Int, h: Int) = Photo(id = number, date = date, sizes = listOf(PhotoSize(type = "f", w = w, h = h, size = bytes.size, cdn_url = at, file_unique_id = name)), file_unique_id = name)
            val first = input.thumbnail_file_unique_id?.let { photo(it, "https://$MADE_UP_PICTURES/file/$it", input.video?.width ?: 100, input.video?.height ?: 100) }
            val size = bytes.size
            when (input.kind) {
                UploadKind.UPLOAD_KIND_PHOTO -> { val new = size(bytes).let { (w, h) -> photo(name, at, w, h) }; media[number] = MessageMedia(photo = MessagePhoto(new)); UploadComplete(name, photo = new) }
                UploadKind.UPLOAD_KIND_VIDEO -> { val info = input.video!!; val new = Video(id = number, date = date, w = info.width, h = info.height, duration = info.duration, size = size, photo = first, cdn_url = at, is_animated = info.is_animated, has_audio = info.has_audio, file_unique_id = name); media[number] = MessageMedia(video = MessageVideo(new)); UploadComplete(name, video = new) }
                UploadKind.UPLOAD_KIND_VOICE -> { val info = input.voice!!; val new = Voice(id = number, date = date, duration = info.duration, size = size, mime_type = input.mime_type, cdn_url = at, waveform = info.waveform, file_unique_id = name); media[number] = MessageMedia(voice = MessageVoice(new)); UploadComplete(name, voice = new) }
                else -> { val new = Document(id = number, file_name = java.net.URLDecoder.decode(input.file_name.replace("+", "%2B"), "UTF-8"), mime_type = input.mime_type, size = size, cdn_url = at, date = date, photo = first, file_unique_id = name); media[number] = MessageMedia(document = MessageDocument(new)); UploadComplete(name, document = new) }
            }.also { complete = it }
        }
    }

    /** The demo knows how to look at a picture. */
    var size: (ByteArray) -> Pair<Int, Int> = { 100 to 100 }

    private fun begin(input: CreateUploadInput): Load? {
        if (input.client_upload_id.size != 16 || input.byte_count <= 0 || input.mime_type.isBlank() || input.file_name.isBlank()) return null
        val load = loads.getOrPut(input.client_upload_id) { Load(input, loads.size + 1) }
        if (load.input.copy(inline_data = null) != input.copy(inline_data = null)) return null
        input.inline_data?.let { all -> if (load.complete == null) { all.toByteArray().asList().chunked(PART).forEachIndexed { i, part -> load.take(SaveUploadPartInput(load.id, i, part.toByteArray().toByteString())) }; if (!wontHave(input)) load.finish() } }
        return load
    }

    private fun media(input: InputMedia) = media[input.photo?.photo_id ?: input.video?.video_id ?: input.document?.document_id ?: input.voice?.voice_id ?: 0]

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
            RpcResult(getChats = GetChatsResult(page.map { it.dialog }, page.map { it.now() }, page.mapNotNull { spaces[it.chat.space_id] }.distinct(), named(page.flatMap { listOf(it.now().last_msg_id?.let(it.messages::get)?.from_id, it.with()) }), page.mapNotNull { it.messages[it.now().last_msg_id ?: 0]?.copy(attachments = null) }, next_offset = if (page.size < all.size) ChatListOffset(page.last().chat.id) else null))
        }
        Method.GET_CHAT -> (room(call.getChat!!.peer_id) ?: call.getChat!!.peer_id?.user?.let { users[it.user_id] }?.let { with -> val id = (rooms.keys.maxOrNull() ?: 0) + 1; chat(id, "", with); rooms[id] })?.let { it.met = true; RpcResult(getChat = GetChatResult(chat = it.now(), dialog = it.dialog, messages = if (call.getChat!!.include_recent_messages) it.messages.values.toList().takeLast(100).reversed() else emptyList(), user = users[it.with()], pinned_message_ids = it.pins)) }
        Method.GET_CHAT_HISTORY -> {
            val input = call.getChatHistory!!
            room(input.peer_id)?.let { val page = it.messages.headMap(input.before_id ?: Long.MAX_VALUE).values.toList().takeLast(input.limit ?: 50).reversed(); RpcResult(getChatHistory = GetChatHistoryResult(page, seq = it.changes.size.toLong(), message_acks = acks(it, page))) }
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
                    val message = Message(id = id, from_id = me.id, peer_id = room.chat.peer_id, chat_id = room.chat.id, message = input.message, reply_to_msg_id = input.reply_to_msg_id, out_ = true, date = rounded(), rev = 1, media = input.media?.let { if (it.nudge != null) MessageMedia(nudge = MessageNudge()) else media(it) ?: return null }, entities = input.entities, grouped_id = input.grouped_id)
                    room.add(message); made = room.change(Update(new_message = UpdateNewMessage(message))); modes += input.send_mode; onSent(room.chat.id, input.message.orEmpty()); room.chat.id to id
                }
                // Asked again, the server only says which message it was.
                RpcResult(sendMessage = SendMessageResult(listOfNotNull(Update(update_message_id = UpdateMessageId(id, number)), made)))
            }
        }
        Method.PIN_MESSAGE -> { val input = call.pinMessage!!; room(input.peer_id)?.takeIf { input.message_id in it.messages }?.let { RpcResult(pinMessage = PinMessageResult(listOf(pinMessage(it, input.message_id, !input.unpin)))) } }
        Method.FORWARD_MESSAGES -> { val input = call.forwardMessages!!; val from = room(input.from_peer_id); val to = room(input.to_peer_id)
            if (from == null || to == null) null else RpcResult(forwardMessages = ForwardMessagesResult(input.message_ids.mapNotNull(from.messages::get).map { forward(from, it, to) }))
        }
        Method.GET_AGENT_SESSION_STATES -> room(call.getAgentSessionStates!!.peer_id)?.let { room -> RpcResult(getAgentSessionStates = GetAgentSessionStatesResult(agents.values.filter { it.peer_id == room.chat.peer_id })) }
        Method.CONTROL_AGENT_SESSION -> agents[call.controlAgentSession!!.agent_session_id]?.let { onStop(it); RpcResult(controlAgentSession = ControlAgentSessionResult(1)) }
        Method.INVOKE_MESSAGE_ACTION -> { val input = call.invokeMessageAction!!; room(input.peer_id)?.messages?.get(input.message_id)?.let { message -> val id = ++pressed; filled = input.form; onPress(message, input.action_id)?.let { push(changeAccount(Update(message_action_answered = UpdateMessageActionAnswered(id, it)))) }; RpcResult(invokeMessageAction = InvokeMessageActionResult(id)) } }
        Method.CREATE_UPLOAD -> { val input = call.createUpload!!; begin(input)?.let { RpcResult(createUpload = CreateUploadResult(it.id, PART, it.parts, seconds() + 86_400, it.had(), it.complete, piece_granularity = GRAIN)) } }
        Method.SAVE_UPLOAD_PART -> { val input = call.saveUploadPart!!; loads.values.find { it.id == input.upload_id }?.let { if (it.take(input)) RpcResult(saveUploadPart = SaveUploadPartResult()) else null } }
        Method.FINISH_UPLOAD -> loads.values.find { it.id == call.finishUpload!!.upload_id }?.let { load ->
            val missing = (0 until load.parts).toSet() - load.had().toSet()
            RpcResult(finishUpload = if (missing.isNotEmpty()) FinishUploadResult(missing = UploadMissingParts(missing.toList())) else if (wontHave(load.input)) FinishUploadResult(failed = UploadFailure(UploadFailure.Code.UPLOAD_FAILURE_INVALID_MEDIA)) else FinishUploadResult(complete = load.finish()))
        }
        Method.GET_MESSAGES -> { val input = call.getMessages!!; room(input.peer_id)?.let { val some = input.message_ids.mapNotNull { id -> it.messages[id] }; RpcResult(getMessages = GetMessagesResult(some, seq = it.changes.size.toLong(), message_acks = acks(it, some))) } }
        Method.READ_MESSAGES -> {
            val input = call.readMessages!!; readAs = input.peer_id
            room(input.peer_id)?.let { room ->
                val gone = room.mentions + room.reactions; if (input.read_activity == true && gone.isNotEmpty()) { room.mentions.clear(); room.reactions.clear(); push(meant(room, gone = gone)) }
                RpcResult(readMessages = ReadMessagesResult(listOfNotNull(read(room, input.max_id ?: room.lastId))))
            }
        }
        Method.UPDATE_DIALOG_OPEN -> room(call.updateDialogOpen!!.peer_id)?.let { open(it, call.updateDialogOpen!!.open_); RpcResult(updateDialogOpen = UpdateDialogOpenResult(it.now(), it.dialog, users[it.with()])) }
        Method.UPDATE_DIALOG_ORDER -> room(call.updateDialogOrder!!.peer_id)?.let { room -> call.updateDialogOrder!!.pinned?.let { pin(room, it); told(room) }; RpcResult(updateDialogOrder = UpdateDialogOrderResult(room.now(), room.dialog, users[room.with()])) }
        Method.UPDATE_DIALOG_ARCHIVED -> room(call.updateDialogArchived!!.peer_id)?.let { room ->
            val archived = call.updateDialogArchived!!.archived; val same = (room.dialog.archived == true) == archived; room.dialog = room.dialog.copy(archived = archived)
            RpcResult(updateDialogArchived = UpdateDialogArchivedResult(if (same) emptyList() else listOf(changeAccount(Update(dialog_archived = UpdateDialogArchived(room.chat.peer_id, archived))))))
        }
        Method.MARK_AS_UNREAD -> room(call.markAsUnread!!.peer_id)?.let { RpcResult(markAsUnread = MarkAsUnreadResult(if (it.dialog.unread_mark == true) emptyList() else listOf(mark(it, true)))) }
        Method.UPDATE_DIALOG_NOTIFICATION_SETTINGS -> { val input = call.updateDialogNotificationSettings!!; room(input.peer_id)?.let { RpcResult(updateDialogNotificationSettings = UpdateDialogNotificationSettingsResult(listOf(mute(it, input.notification_settings)))) } }
        Method.UPDATE_DIALOG_FOLLOW_MODE -> { val input = call.updateDialogFollowMode!!; room(input.peer_id)?.let { room -> room.dialog = room.dialog.copy(follow_mode = input.follow_mode); RpcResult(updateDialogFollowMode = UpdateDialogFollowModeResult(listOf(changeAccount(Update(dialog_follow_mode = UpdateDialogFollowMode(room.chat.peer_id, input.follow_mode)))))) } }
        Method.EDIT_MESSAGE -> { val input = call.editMessage!!; room(input.peer_id)?.let { room -> room.messages[input.message_id]?.let { old ->
            val new = old.copy(message = input.text, block_content = null, edit_date = seconds(), rev = (old.rev ?: 0) + 1); room.messages[old.id] = new; RpcResult(editMessage = EditMessageResult(listOf(room.change(Update(edit_message = UpdateEditMessage(new))))))
        } } }
        Method.DELETE_MESSAGES -> { val input = call.deleteMessages!!; room(input.peer_id)?.let { room -> input.message_ids.forEach { room.messages -= it }; room.findNewest(); room.count(); RpcResult(deleteMessages = DeleteMessagesResult(listOf(room.change(Update(delete_messages = UpdateDeleteMessages(input.message_ids, room.chat.peer_id)))))) } }
        Method.ACKNOWLEDGE_MESSAGES -> { val input = call.acknowledgeMessages!!; val id = input.message_id!!; room(input.peer_id)?.let { room ->
            val before = room.acks[id]?.get(me.id); val same = if (input.clear) before?.cleared != false else before?.cleared == false
            if (id !in room.messages && !input.clear) null
            // Whoever doesn't know how it stands is told, and nothing changes.
            else RpcResult(acknowledgeMessages = AcknowledgeMessagesResult(if (same || input.expected_revision != (before?.revision ?: 0L)) listOfNotNull(before?.let { Update(acknowledgement = ChatAcknowledgement(room.chat.id, me.id, id, users[me.id], room.chat.peer_id, it.revision, it.cleared, it)) }) else listOf(ack(room, id, me.id, !input.clear))))
        } }
        Method.GET_PEER_BOT_COMMANDS -> room(call.getPeerBotCommands!!.peer_id)?.let { room -> RpcResult(getPeerBotCommands = GetPeerBotCommandsResult((members[room.chat.id].orEmpty() + listOfNotNull(room.with())).mapNotNull { id -> commands[id]?.let { PeerBotCommands(users[id], it) } })) }
        Method.ADD_REACTION -> call.addReaction!!.let { input -> room(input.peer_id)?.let { room -> room.messages[input.message_id]?.let { old ->
            val new = Reaction(input.emoji, me.id, old.id, room.chat.id, seconds()); room.messages[old.id] = old.copy(reactions = MessageReactions(old.reactions?.reactions.orEmpty().filterNot { it.user_id == me.id && it.emoji == new.emoji } + new)); RpcResult(addReaction = AddReactionResult(listOf(Update(update_reaction = UpdateReaction(new)))))
        } } }
        Method.DELETE_REACTION -> call.deleteReaction!!.let { input -> room(input.peer_id)?.let { room -> room.messages[input.message_id]?.let { old ->
            room.messages[old.id] = old.copy(reactions = MessageReactions(old.reactions?.reactions.orEmpty().filterNot { it.user_id == me.id && it.emoji == input.emoji }).takeIf { it.reactions.isNotEmpty() }); RpcResult(deleteReaction = DeleteReactionResult(listOf(Update(delete_reaction = UpdateDeleteReaction(emoji = input.emoji, chat_id = room.chat.id, message_id = old.id, user_id = me.id)))))
        } } }
        Method.CREATE_CHAT -> { val input = call.createChat!!; val room = make(input.title, input.space_id); RpcResult(createChat = CreateChatResult(room.now(), room.dialog)) }
        Method.CREATE_SUBTHREAD -> { val input = call.createSubthread!!; rooms[input.parent_chat_id]?.let { parent ->
            val room = make(null, parent.chat.space_id); room.chat = room.chat.copy(parent_chat_id = parent.chat.id, parent_message_id = input.parent_message_id, untitled = null, title = "Re: ${parent.messages[input.parent_message_id]?.message?.take(30)}")
            val anchor = parent.messages[input.parent_message_id]?.copy(replies = MessageReplies(room.chat.id)); anchor?.let { parent.messages[it.id] = it }; RpcResult(createSubthread = CreateSubthreadResult(room.now(), room.dialog, anchor))
        } }
        Method.UPDATE_CHAT_INFO -> { val input = call.updateChatInfo!!; rooms[input.chat_id]?.let { room -> room.chat = room.chat.copy(title = input.title ?: room.chat.title, emoji = input.emoji ?: room.chat.emoji, untitled = false); room.change(Update(chat_info = UpdateChatInfo(room.chat.id, title = input.title, emoji = input.emoji, untitled = false))); RpcResult(updateChatInfo = UpdateChatInfoResult(room.now())) } }
        Method.DELETE_CHAT -> room(call.deleteChat!!.peer_id)?.let { leave(it.chat.id); RpcResult(deleteChat = DeleteChatResult()) }
        Method.GET_CHAT_PARTICIPANTS -> rooms[call.getChatParticipants!!.chat_id]?.let { room -> val who = members[room.chat.id] ?: (room.messages.values.map { it.from_id } + me.id).toSet(); RpcResult(getChatParticipants = GetChatParticipantsResult(who.map { ChatParticipant(it, room.chat.date ?: 0) }, named(who.toList()))) }
        Method.ADD_CHAT_PARTICIPANT -> call.addChatParticipant!!.let { input -> rooms[input.chat_id]?.let { room -> members[room.chat.id] = (members[room.chat.id] ?: setOf(me.id)) + input.user_id!!; RpcResult(addChatParticipant = AddChatParticipantResult(ChatParticipant(input.user_id!!, seconds()))) } }
        Method.REMOVE_CHAT_PARTICIPANT -> call.removeChatParticipant!!.let { input -> rooms[input.chat_id]?.let { room -> members[room.chat.id] = (members[room.chat.id] ?: setOf(me.id)) - input.user_id!!; RpcResult(removeChatParticipant = RemoveChatParticipantResult()) } }
        Method.SEARCH_USERS -> RpcResult(searchUsers = SearchUsersResult(call.searchUsers!!.query.trim().let { words -> users.values.filter { it.id != me.id && ("${it.first_name} ${it.last_name.orEmpty()} ${it.username.orEmpty()}").contains(words, ignoreCase = true) }.map { it.copy(min = true) } }))
        Method.SEARCH_MESSAGES_GLOBAL -> call.searchMessagesGlobal!!.let { input -> val words = input.query.trim(); val within = input.peer_id?.let(::room)
            RpcResult(searchMessagesGlobal = SearchMessagesGlobalResult(rooms.values.filter { within == null || it === within }.flatMap { room -> room.messages.values.filter { it.message.orEmpty().contains(words, ignoreCase = true) } }.sortedByDescending { it.date }.take(input.limit ?: 20).map {
                val at = it.message!!.indexOf(words, ignoreCase = true); GlobalMessageSearchHit(it.peer_id, it.chat_id, it.id, it.date, it.from_id, listOf(GlobalSearchExcerpt(GlobalSearchExcerpt.Field.BODY, it.message!!, listOf(GlobalSearchExcerpt.Range(at, words.length)))))
            }))
        }
        Method.UPDATE_PROFILE -> call.updateProfile!!.let { input -> val new = users.getValue(me.id).let { it.copy(first_name = input.first_name ?: it.first_name, last_name = input.last_name ?: it.last_name, bio = input.bio ?: it.bio) }; users[me.id] = new; RpcResult(updateProfile = UpdateProfileResult(new)) }
        Method.CHECK_USERNAME -> { val name = call.checkUsername!!.username.trim(); RpcResult(checkUsername = CheckUsernameResult(name, if (!Regex("[\\p{L}\\p{N}_]{2,64}").matches(name)) UsernameAvailability.USERNAME_INVALID else users.values.find { it.username.equals(name, ignoreCase = true) }.let { if (it == null) UsernameAvailability.USERNAME_AVAILABLE else if (it.id == me.id) UsernameAvailability.USERNAME_CURRENT else UsernameAvailability.USERNAME_TAKEN })) }
        Method.CHANGE_USERNAME -> { val new = users.getValue(me.id).copy(username = call.changeUsername!!.username.ifBlank { null }); users[me.id] = new; RpcResult(changeUsername = ChangeUsernameResult(new)) }
        Method.SET_PROFILE_PHOTO -> { val name = call.setProfilePhoto!!.file_unique_id; val new = users.getValue(me.id).copy(profile_photo = if (name.isEmpty()) null else UserProfilePhoto(cdn_url = "https://$MADE_UP_PICTURES/file/$name", file_unique_id = name)); users[me.id] = new; RpcResult(setProfilePhoto = SetProfilePhotoResult(new)) }
        Method.GET_UNREAD_ACTIVITY -> { val input = call.getUnreadActivity!!; room(input.peer_id)?.let { RpcResult(getUnreadActivity = GetUnreadActivityResult((if (input.reactions) it.reactions else it.mentions).toList(), it.mentions.size, it.reactions.size, true)) } }
        Method.READ_ACTIVITY -> { val input = call.readActivity!!; room(input.peer_id)?.let { room ->
            val last = input.max_id ?: Long.MAX_VALUE; val gone = input.message_ids.toSet() + (if (input.all_mentions) room.mentions.filter { it <= last } else emptyList()) + if (input.all_reactions) room.reactions.filter { it <= last } else emptyList()
            room.mentions -= gone; room.reactions -= gone; push(meant(room, gone = gone)); RpcResult(readActivity = ReadActivityResult())
        } }
        Method.UNPIN_ALL_MESSAGES -> room(call.unpinAllMessages!!.peer_id)?.let { room -> room.pins = emptyList(); RpcResult(unpinAllMessages = UnpinAllMessagesResult(listOf(room.change(Update(pinned_messages = UpdatePinnedMessages(room.chat.peer_id, emptyList())))))) }
        Method.GET_PEER_BOTS -> room(call.getPeerBots!!.peer_id)?.let { room -> RpcResult(getPeerBots = GetPeerBotsResult((members[room.chat.id].orEmpty() + listOfNotNull(room.with()) + agents.values.filter { it.peer_id == room.chat.peer_id }.map { it.bot_user_id }).mapNotNull { users[it] }.filter { it.bot == true }.map { PeerBot(it, if (room.chat.id in settings) listOf(BotCapability(BotCapability.Kind.CHAT_SETTINGS, 1)) else emptyList()) })) }
        Method.REQUEST_BOT_CHAT_SETTINGS -> room(call.requestBotChatSettings!!.peer_id)?.let { RpcResult(requestBotChatSettings = RequestBotChatSettingsResult(settings[it.chat.id]?.let { now -> BotChatSettingsResponse(document = now) } ?: BotChatSettingsResponse(problem = BotChatSettingsProblem(BotChatSettingsProblem.Code.UNREACHABLE, "The bot isn’t there.")))) }
        Method.INVOKE_BOT_CHAT_SETTINGS_ITEM -> { val input = call.invokeBotChatSettingsItem!!; room(input.peer_id)?.takeIf { it.chat.id in settings }?.let { RpcResult(invokeBotChatSettingsItem = InvokeBotChatSettingsItemResult(set(it.chat.id, input))) } }
        Method.UPDATE_CHAT_VISIBILITY -> { val input = call.updateChatVisibility!!; rooms[input.chat_id]?.let { room -> room.chat = room.chat.copy(is_public = input.is_public); if (!input.is_public) members[room.chat.id] = input.participants.mapNotNull { it.user_id }.toSet(); push(room.change(Update(chat_visibility = UpdateChatVisibility(room.chat.id, input.is_public)))); RpcResult(updateChatVisibility = UpdateChatVisibilityResult(room.now())) } }
        Method.GET_SPACE_MEMBERS -> { val space = call.getSpaceMembers!!.space_id; spaces[space]?.let { RpcResult(getSpaceMembers = GetSpaceMembersResult(listOf(Member(id = 1, space_id = space, user_id = me.id, role = if (space in leads) Member.Role.ADMIN else Member.Role.MEMBER)))) } }
        Method.INVITE_TO_INLINE -> { val id = (users.keys.maxOrNull() ?: 0) + 1; val new = User(id = id, email = call.inviteToInline!!.email); val chat = (rooms.keys.maxOrNull() ?: 0) + 1; chat(chat, "", new); val room = rooms.getValue(chat); RpcResult(inviteToInline = InviteToInlineResult(new, room.now(), room.dialog)) }
        Method.GET_USER_SETTINGS -> RpcResult(getUserSettings = GetUserSettingsResult(UserSettings(notification_settings = notifying)))
        Method.UPDATE_USER_SETTINGS -> { call.updateUserSettings!!.user_settings?.notification_settings?.let { notifying = it }; RpcResult(updateUserSettings = UpdateUserSettingsResult()) }
        Method.REGISTER_DEVICE -> if (pushes) { device = call.registerDevice; RpcResult(registerDevice = RegisterDeviceResult()) } else null
        Method.UNREGISTER_DEVICE -> { device = null; RpcResult(unregisterDevice = UnregisterDeviceResult()) }
        Method.SEARCH_MESSAGES -> { val input = call.searchMessages!!; room(input.peer_id)?.let { room -> RpcResult(searchMessages = SearchMessagesResult(room.messages.headMap(input.offset_id ?: Long.MAX_VALUE, false).descendingMap().values.filter { one -> val media = one.media; when (input.filter) { SearchMessagesFilter.FILTER_PHOTO_VIDEO -> media?.photo != null || media?.video != null; SearchMessagesFilter.FILTER_DOCUMENTS -> media?.document != null; SearchMessagesFilter.FILTER_LINKS -> "https://" in one.message.orEmpty(); SearchMessagesFilter.FILTER_VOICE_MEMOS -> media?.voice != null; else -> true } }.take(input.limit ?: 50))) } }
        Method.GET_SESSIONS -> RpcResult(getSessions = GetSessionsResult(sessions.toList()))
        Method.REVOKE_SESSION -> { sessions.removeAll { it.id == call.revokeSession!!.session_id }; RpcResult(revokeSession = RevokeSessionResult(revoked = true)) }
        Method.SEND_COMPOSE_ACTION -> { typing = call.sendComposeAction!!.action; RpcResult(sendComposeAction = SendComposeActionResult()) }
        else -> null
    }

    /** What each bot can be asked with a word after a slash. */
    val commands = HashMap<Long, List<BotCommand>>()
    /** What came with the button that was pressed last. */
    var filled: MessageFormSubmission? = null
        private set
    /** How each message that was sent is to be told to the others. */
    val modes = ArrayList<MessageSendMode?>()

    /** Who is in a chat, where that isn't simply everyone who wrote. */
    val members = HashMap<Long, Set<Long>>()
    val sessions = ArrayList<AccountSession>()
    /** Threads aren't in the main list until someone opens them. */
    private fun make(title: String?, space: Long?): Room {
        val id = (rooms.keys.maxOrNull() ?: 0) + 1; val peer = Peer(chat = PeerChat(id)); members[id] = setOf(me.id)
        return Room(Chat(id = id, title = title ?: "Untitled", untitled = if (title == null) true else null, peer_id = peer, date = seconds(), space_id = space, created_by = me.id), Dialog(peer = peer, chat_id = id, unread_count = 0)).also { rooms[id] = it }
    }

    /** A change that is read later has the message as it is then. One of a message that is gone is only a number. */
    private fun Update.now(): Update {
        val message = new_message?.message ?: edit_message?.message ?: return this
        val now = rooms[message.chat_id]?.messages?.get(message.id) ?: return Update(seq = seq, date = date, chat_skip_pts = UpdateChatSkipPts(message.chat_id))
        return if (new_message != null) copy(new_message = UpdateNewMessage(now)) else copy(edit_message = UpdateEditMessage(now))
    }

    private fun Update.about(): Room? = rooms[chat_open?.chat?.id ?: user_added_to_chat?.chat_id ?: chat_permissions?.chat_id ?: update_read_max_id?.peer_id?.let { peer -> peer.chat?.chat_id ?: rooms.values.find { it.chat.peer_id == peer }?.chat?.id }]
}

private const val PART = 512 * 1024
private const val GRAIN = 16 * 1024

fun person(id: Long, name: String) = User(id = id, first_name = name)
