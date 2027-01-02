package chat.inline.core

import chat.inline.protocol.Member as SpaceMember
import chat.inline.core.data.Letter
import chat.inline.core.data.Lines
import chat.inline.core.data.Listed
import chat.inline.core.data.Onward
import chat.inline.core.data.OutgoingRow
import chat.inline.core.data.Store
import chat.inline.core.data.Wish
import chat.inline.core.data.letter
import chat.inline.core.data.onward
import chat.inline.core.data.pairs
import chat.inline.core.data.states
import chat.inline.core.data.with
import chat.inline.core.data.withWishes
import chat.inline.core.engine.Bucket
import chat.inline.core.engine.ConnectionLost
import chat.inline.core.engine.Engine
import chat.inline.core.engine.Link
import chat.inline.core.engine.NoAnswer
import chat.inline.core.engine.Refusal
import chat.inline.core.engine.Step
import chat.inline.protocol.*
import chat.inline.protocol.AcknowledgeMessagesInput
import chat.inline.protocol.GetPeerBotCommandsInput
import chat.inline.protocol.InputMedia
import chat.inline.protocol.InputMediaNudge
import chat.inline.protocol.MessageAck
import chat.inline.protocol.MessageFormSubmission
import chat.inline.protocol.MessageSendMode
import chat.inline.protocol.PeerBotCommands
import chat.inline.protocol.Update
import chat.inline.protocol.UpdateComposeAction.ComposeAction
import chat.inline.protocol.UpdateMessageId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.transform
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okio.ByteString.Companion.toByteString
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlin.random.Random
import kotlinx.coroutines.withTimeoutOrNull

/** Someone does something in a chat right now. */
data class Doing(val person: Long, val action: ComposeAction)
/** A message that has the words someone looked for. [marks] are where they stand in [text]. */
data class Found(val chat: Long, val message: Long, val from: Long, val date: Long, val text: String, val marks: List<IntRange>)
/** The people in a chat, and since when each is in it. */
data class Member(val person: User, val since: Long)
/** Unread messages of a chat that are meant for the person, the oldest first: those that mention or answer them, and their own that someone reacted to. */
data class Meant(val mentions: List<Long> = emptyList(), val reactions: List<Long> = emptyList()) {
    internal fun without(ids: Collection<Long>) = Meant(mentions - ids.toSet(), reactions - ids.toSet())
}

/** Something that the person wants to hear of. */
sealed interface News {
    /** [urgent]: it rings in any case. */
    class Said(val chat: Listed, val message: Message, val from: User?, val urgent: Boolean, val silent: Boolean) : News
    /** To a message of the person's own. */
    class Reacted(val chat: Listed, val message: Message, val from: User?, val emoji: String, val silent: Boolean) : News
    /** These were taken away again. */
    class Gone(val chat: Long, val messages: Set<Long>) : News
}

/** The message is so far back that not everything up to it can be shown. */
class TooFar : Exception("too far back")

/** A signed-in account: what the screens show and do. */
class Account(
    private val store: Store,
    private val engine: Engine,
    val outbox: Outbox,
    /** Milliseconds since 1970. */
    private val clock: () -> Long = System::currentTimeMillis,
    private val random: Random = Random.Default,
    /** For the log. */
    private val problem: (Throwable) -> Unit = {},
) {
    val link: StateFlow<Link> get() = engine.link
    /** The server doesn't know this session any more, as it seems. */
    val stranger: StateFlow<Boolean> get() = engine.stranger
    /** What was done here and isn't confirmed yet. */
    private val wishes = MutableStateFlow(emptyList<Wish>())
    /** Every chat of the person, the pinned ones first and then by what happened last. */
    val chats: Flow<List<Listed>> = store.list().combine(wishes) { seen, wishes -> seen.withWishes(wishes) }.distinctUntilChanged()
    val spaces: Flow<List<Space>> get() = store.spaces
    /** Whose account it is. */
    val self: Flow<User?> get() = store.self

    /** Keeps everything level with the server and sends what is waiting, until cancelled or signed out by the server. */
    suspend fun run() = coroutineScope {
        launch { deliver() }; launch { upload() }; launch { meet() }; launch { fetch() }; launch { forget() }; launch { listen() }
        launch { store.outgoingChanges.collectLatest { delay(MESSAGE_COMES_BACK); settle() } }
        engine.run()
        coroutineContext.cancelChildren()
    }

    // ---- reading ----

    fun lines(chat: Long, limit: Int): Flow<Lines> = store.lines(chat, limit).combine(wishes) { seen, wishes -> seen.withWishes(chat, wishes) }.distinctUntilChanged()
    /** Null while it isn't known. */
    fun chat(id: Long): Flow<Listed?> = store.chat(id).combine(wishes) { seen, wishes -> seen.withWishes(wishes) }.distinctUntilChanged()

    /** Goes up when [users] or [quoted] have something new to say. */
    val people: StateFlow<Int> get() = store.people
    private val strangers = MutableStateFlow(emptySet<Long>())
    /** Those the server doesn't know, such as people who deleted their account. */
    private val nobody = MutableStateFlow(emptySet<Long>())

    /** Who they are. Those that aren't here are asked for, since messages come without the people who wrote them. Someone that nobody knows has no name. */
    suspend fun users(ids: Set<Long>): Map<Long, User> {
        val gone = nobody.value; val here = store.users(ids).filterValues { it.named() }
        strangers.update { it + (ids - here.keys - gone).filter { id -> id > 0 } }
        return here + (ids - here.keys).intersect(gone).associateWith { User(id = it) }
    }

    /** Messages that others answer. They can be far back, so they aren't among those that are kept. */
    private val far = MutableStateFlow(emptyMap<Pair<Long, Long>, Message?>())
    private val wanted = MutableStateFlow(emptySet<Pair<Long, Long>>())

    /** The messages that others answer, by number. Those that aren't here are asked for, and [people] goes up when they came. Null: it is gone. */
    suspend fun quoted(chat: Long, ids: Set<Long>): Map<Long, Message?> {
        val here = store.messages(chat, ids); val known = far.value; val (seen, new) = (ids - here.keys).partition { chat to it in known }
        if (new.isNotEmpty()) wanted.update { it + new.map { id -> chat to id } }
        return seen.associateWith { known[chat to it] } + here
    }

    /** Those that changed or went since are asked for again, once someone wants to see them. */
    private suspend fun forget(): Unit = store.elsewhere.collect { changed ->
        val all = changed.filter { it.second == 0L }.mapTo(HashSet()) { it.first }; val old = far.value.keys.filter { it in changed || it.first in all }
        if (old.isNotEmpty()) { far.update { it - old.toSet() }; store.people.update { it + 1 } }
    }

    private suspend fun fetch(): Unit = wanted.collect {
        while (true) {
            val chat = wanted.value.firstOrNull()?.first ?: break; val some = wanted.value.filter { it.first == chat }.take(MOST_MESSAGES)
            stubbornly {
                engine.link.first { it == Link.Online }
                val found = engine.call(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(store.peer(chat), some.map { it.second }))).getMessages!!.messages.associateBy { chat to it.id }
                far.update { it + some.associateWith(found::get) }; store.people.update { it + 1 }
            }
            wanted.update { it - some.toSet() }
        }
    }

    /** Of some we only have the number, such as people who were invited and didn't come yet. */
    private fun User.named() = !(first_name.isNullOrEmpty() && last_name.isNullOrEmpty() && username.isNullOrEmpty())

    private suspend fun meet(): Unit = strangers.collect {
        while (true) {
            val some = strangers.value.take(MOST_PEOPLE).ifEmpty { break }
            stubbornly {
                engine.link.first { it == Link.Online }
                val found = engine.call(RpcCall(Method.GET_USERS, getUsers = GetUsersInput(some))).getUsers!!.users
                store.put(found); val gone = some - found.filter { it.named() }.map { it.id }.toSet()
                if (gone.isNotEmpty()) { nobody.update { it + gone }; store.people.update { it + 1 } }
            }
            strangers.update { it - some.toSet() }
        }
    }

    /**
     * Runs while someone looks at the chat. Brings its newest messages as they are now, once at the start and once after
     * each new connection: reactions made while there was none are not among the changes we could ask for. And again when
     * the chat was read anew together with the others, since then only its newest message is here.
     */
    suspend fun watch(chat: Long) {
        engine.need(chat)
        engine.link.collectLatest { link ->
            if (link != Link.Online) return@collectLatest
            coroutineScope {
                launch { stubbornly { around(chat) } }; launch { stubbornly { agents(chat) } }; launch { meant(chat) }
                stubbornly { refresh(chat) }
                launch { store.unsure(chat, MOST_MESSAGES).collect { some -> stubbornly { complete(chat, some) } } }
                store.bare(chat).collect { stubbornly { refresh(chat) } }
            }
        }
    }

    private val _pins = MutableStateFlow(emptyMap<Long, List<Long>>())
    /** The messages that are pinned in a chat, the one that was pinned last first. Of chats that were open since the app started: nothing of it is stored. */
    val pins: StateFlow<Map<Long, List<Long>>> = _pins.asStateFlow()

    /** What only the chat as a whole tells: what is pinned in it, and whether the person is there. */
    private suspend fun around(chat: Long) {
        val found = engine.call(RpcCall(Method.GET_CHAT, getChat = GetChatInput(store.peer(chat)))).getChat ?: return
        _pins.update { it + (chat to found.pinned_message_ids) }
        found.user?.let { user -> user.status?.let { status -> _present.update { it + (user.id to status) } } }
    }

    private val renewed = java.util.concurrent.ConcurrentHashMap<Pair<Long, Long>, Long>()
    /**
     * Asks for a message again. The address of a file is good for a week, and then a new one is needed. Once a minute is
     * enough, and all who want the same share it. Null: nothing new came of it.
     */
    suspend fun renew(chat: Long, message: Long): Message? {
        if (message <= 0) return null
        val now = clock(); val before = renewed.put(chat to message, now)
        if (before != null && now - before < 60_000) { renewed[chat to message] = before; delay(1_500); return store.messages(chat, setOf(message))[message] ?: far.value[chat to message] }
        repeat(3) {
            val fits = store.asking(chat) { asked ->
                val found = engine.call(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(store.peer(chat), listOf(message)))).getMessages ?: return null
                val one = found.messages.find { it.id == message } ?: return null
                if (store.renew(asked, found)) { if (chat to message in far.value) far.update { it + (chat to message to one) }; return one }
                false
            }
            if (!fits) delay(500)
        }
        return null
    }

    /** The same for someone's photo. */
    suspend fun renew(person: Long): User? {
        val now = clock(); val before = renewed.put(0L to person, now); if (before != null && now - before < 60_000) { renewed[0L to person] = before; return store.users(setOf(person))[person] }
        val found = engine.call(RpcCall(Method.GET_USERS, getUsers = GetUsersInput(listOf(person)))).getUsers?.users.orEmpty().filter { it.named() }; store.put(found); return found.firstOrNull()
    }

    /** A chat that was read as a whole came without who has seen to its messages. */
    private suspend fun complete(chat: Long, some: List<Long>) {
        store.asking(chat) { asked -> engine.call(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(store.peer(chat), some))).getMessages?.let { store.renew(asked, it) } }
    }

    private suspend fun refresh(chat: Long) {
        val input = GetChatHistoryInput(store.peer(chat), limit = PAGE, mode = GetChatHistoryMode.HISTORY_MODE_LATEST); var wait = 500L
        while (true) {
            try {
                store.asking(chat) { asked ->
                    val page = engine.call(RpcCall(Method.GET_CHAT_HISTORY, getChatHistory = input)).getChatHistory ?: return
                    // It can have a change that is only being stored here.
                    repeat(10) { if (store.newest(asked, page, PAGE)) return; delay(50) }
                }
            } catch (refusal: Refusal) {
                if (refusal.passing) throw refusal
                // Not ours any more, and we didn't hear why. The engine finds out.
                return engine.need(chat, changed = true)
            }
            // A change is on its way here, or was missed.
            engine.need(chat, changed = true); delay(wait); wait = minOf(wait * 2, 30_000)
        }
    }

    /** Gets the messages before those in [lines] from the server. They arrive in [lines]. */
    suspend fun older(chat: Long, lines: Lines) = older(chat, lines.from, PAGE)

    private suspend fun older(chat: Long, before: Long?, most: Int) {
        if (before == null || before == 0L) return
        val input = GetChatHistoryInput(store.peer(chat), limit = most, mode = GetChatHistoryMode.HISTORY_MODE_OLDER, before_id = before)
        repeat(3) {
            store.asking(chat) { asked ->
                val page = engine.call(RpcCall(Method.GET_CHAT_HISTORY, getChatHistory = input)).getChatHistory ?: return
                if (store.older(asked, before, page, most)) return
            }
        }
    }

    /** Gets everything back to a message. How many there are from it on, or null if it is gone. */
    suspend fun reach(chat: Long, message: Long): Int? {
        var last: Long? = null; var still = 0
        while (true) {
            val from = store.heldFrom(chat)
            if (from != null && from <= message) { if (!store.has(chat, message)) return null; return store.count(chat, message).also { if (it > MOST_BACK) throw TooFar() } }
            // All of them have to be here at once, and so many don't fit.
            if (from != null && store.count(chat, from) > MOST_BACK) throw TooFar()
            // Nothing new for ten seconds: that says nothing about the message.
            if (from != last) { last = from; still = 0 } else { if (++still > 100) throw ConnectionLost(); delay(100) }
            // Without any, someone else is bringing the newest ones.
            if (from != null) older(chat, from, MOST_MESSAGES)
        }
    }

    // ---- who does what right now ----

    private val _doing = MutableStateFlow(emptyMap<Long, List<Doing>>())
    /** By chat. Nothing of this is stored. */
    val doing: StateFlow<Map<Long, List<Doing>>> = _doing.asStateFlow()
    private val _present = MutableStateFlow(emptyMap<Long, UserStatus>())
    /** What was heard of people since the app started. It is newer than what they came with. */
    val present: StateFlow<Map<Long, UserStatus>> = _present.asStateFlow()

    private suspend fun listen(): Unit = coroutineScope {
        val ends = HashMap<Pair<Long, Long>, Job>()
        // What someone did while there was no connection wasn't heard.
        launch { engine.link.collect { if (it == Link.Online) _present.value = emptyMap() else leads.clear() } }
        launch { engine.link.collectLatest { if (it == Link.Online) stubbornly { _notifying.value = engine.call(RpcCall(Method.GET_USER_SETTINGS, getUserSettings = GetUserSettingsInput())).getUserSettings?.user_settings?.notification_settings ?: NotificationSettings() } } }
        engine.passing.collect { update ->
            update.agent_session_state?.agent_session?.let { new -> chatOf(new.peer_id ?: update.agent_session_state!!.bucket_peer_id)?.let { chat -> sessions(chat, listOf(new)) } }
            update.pinned_messages?.let { new -> chatOf(new.peer_id)?.let { chat -> _pins.update { it + (chat to new.message_ids) } } }
            update.unread_activity?.let { new -> chatOf(new.peer_id)?.let { chat -> _meant.update { all -> all[chat]?.let { old -> all + (chat to old.without(new.cleared_message_ids).let { Meant((it.mentions + new.unread_mention_ids).distinct().sorted(), (it.reactions + new.unread_reaction_ids).distinct().sorted()) }) } ?: all } } }
            update.message_action_answered?.let { new -> answers.update { all -> (all + (new.interaction_id to new)).let { if (it.size > 64) it - it.keys.first() else it } } }
            update.update_user_settings?.settings?.notification_settings?.let { _notifying.value = it }
            update.update_user_status?.let { new -> new.status?.let { status -> _present.update { it + (new.user_id to status) } } }
            update.update_compose_action?.let { new ->
                val chat = chatOf(new.peer_id) ?: return@let; val who = new.user_id
                fun say(what: Doing?) = _doing.update { all -> val here = all[chat].orEmpty().filterNot { it.person == who } + listOfNotNull(what); if (here.isEmpty()) all - chat else all + (chat to here) }
                ends.remove(chat to who)?.cancel()
                if (new.action == ComposeAction.NONE) say(null) else { say(Doing(who, new.action)); ends[chat to who] = launch { delay(STILL_DOING); say(null) } }
            }
        }
    }

    /** Null: it isn't here, or can't be read now. What comes of that is only that something passing isn't shown. */
    private suspend fun chatOf(peer: Peer?): Long? = peer?.chat?.chat_id ?: peer?.user?.user_id?.let { try { store.direct(it) } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) { problem(trouble); null } }

    // ---- what is meant for the person ----

    private val _meant = MutableStateFlow(emptyMap<Long, Meant>())
    /** Of chats that were open since the app started. How many there are in any other is in its dialog. Nothing of this is stored. */
    val meant: StateFlow<Map<Long, Meant>> = _meant.asStateFlow()

    /** Asks which ones they are whenever the numbers in the dialog don't fit what is known. The first time in any case: what is known can be from before a connection was lost. */
    private suspend fun meant(chat: Long) {
        var first = true
        store.chat(chat).map { seen -> seen.value?.dialog?.let { (it.unread_mentions_count ?: 0) to (it.unread_reactions_count ?: 0) } }.filterNotNull().distinctUntilChanged().collectLatest { (mentions, reactions) ->
            // The change that brought the number says which one it is, a moment later.
            delay(300); val known = _meant.value[chat]?.takeUnless { first }
            suspend fun ask(count: Int, had: List<Long>?, reactions: Boolean) = if (count == 0) emptyList() else if (had?.size == count) had else {
                var all: List<Long> = emptyList(); stubbornly { all = engine.call(RpcCall(Method.GET_UNREAD_ACTIVITY, getUnreadActivity = GetUnreadActivityInput(store.peer(chat), reactions))).getUnreadActivity?.message_ids.orEmpty() }; all
            }
            val now = Meant(ask(mentions, known?.mentions, false), ask(reactions, known?.reactions, true)); first = false; _meant.update { it + (chat to now) }
        }
    }

    /** These were on screen. */
    suspend fun saw(chat: Long, messages: Collection<Long>) {
        val before = _meant.value[chat] ?: return; if (messages.none { it in before.mentions || it in before.reactions }) return
        _meant.update { all -> all + (chat to (all[chat] ?: before).without(messages)) }
        try { engine.call(RpcCall(Method.READ_ACTIVITY, readActivity = ReadActivityInput(store.peer(chat), message_ids = messages.take(1_000)))) }
        catch (trouble: Throwable) { _meant.update { all -> val now = all[chat] ?: Meant(); all + (chat to Meant((now.mentions + before.mentions.filter { it in messages }).distinct().sorted(), (now.reactions + before.reactions.filter { it in messages }).distinct().sorted())) }; throw trouble }
    }

    /** Without looking at them. */
    suspend fun sawAll(chat: Long, reactions: Boolean) {
        val upTo = (if (reactions) _meant.value[chat]?.reactions else _meant.value[chat]?.mentions)?.lastOrNull()
        engine.call(RpcCall(Method.READ_ACTIVITY, readActivity = ReadActivityInput(store.peer(chat), all_mentions = !reactions, all_reactions = reactions, max_id = upTo)))
        _meant.update { all -> all[chat]?.let { all + (chat to if (reactions) it.copy(reactions = emptyList()) else it.copy(mentions = emptyList())) } ?: all }
    }

    // ---- what the person hears of ----

    private val _notifying = MutableStateFlow<NotificationSettings?>(null)
    /** What the person wants to hear of, on all their devices. Null until the server said so. Nothing of this is stored. */
    val notifying: StateFlow<NotificationSettings?> = _notifying.asStateFlow()
    suspend fun notify(how: NotificationSettings) {
        val before = _notifying.value; _notifying.value = how
        try { engine.call(RpcCall(Method.UPDATE_USER_SETTINGS, updateUserSettings = UpdateUserSettingsInput(UserSettings(notification_settings = how)))) } catch (trouble: Throwable) { _notifying.compareAndSet(how, before); throw trouble }
    }

    /** How the server wakes this phone: by way of Google, which knows it by this [installation], and with everything encrypted for [key]. It says no when it can't. */
    suspend fun register(installation: String, key: PushKey) {
        engine.call(RpcCall(Method.REGISTER_DEVICE, registerDevice = RegisterDeviceInput(
            push_content_encryption_key = PushContentEncryptionKey(key.public.toByteString(), key.name, PushContentEncryptionKey.Algorithm.ALGORITHM_X25519_HKDF_SHA256_AES256_GCM), push_content_version = PushKey.FORM,
            notification_method = PushNotificationMethod(PushNotificationProvider.PUSH_NOTIFICATION_PROVIDER_FCM, fcm = FcmNotificationMethod(installation)),
        )))
    }
    suspend fun unregister() { engine.call(RpcCall(Method.UNREGISTER_DEVICE, unregisterDevice = UnregisterDeviceInput())) }

    /** Someone was told of this message in another way. Returns when it is here. */
    suspend fun bring(chat: Long, message: Long) { engine.link.first { it == Link.Online }; engine.need(chat, changed = true); store.chat(chat).first { (it.value?.newest?.id ?: 0) >= message } }
    /** The phone woke up. A connection can have ended meanwhile, and nobody said so. */
    fun check() = engine.check()
    /** The same, and waits for what it finds, a few seconds at most. */
    suspend fun checked() = engine.checked()

    /** What the person wants to hear of, as this phone's own connection tells it. The server decides in the same way about the pushes that it sends. */
    val news: Flow<News> = merge(
        flow {
            val albums = LinkedHashSet<Pair<Long, Long>>()
            store.fresh.collect { some -> for (one in some) {
                // Of several that were sent as one, only the first.
                val album = one.grouped_id; if (album != null && !albums.add(one.chat_id to album)) continue
                if (albums.size > 64) albums.remove(albums.first())
                said(one)?.let { emit(it) }
            } }
        },
        engine.passing.mapNotNull { update -> update.update_reaction?.reaction?.let { reacted(it) } },
        store.removed.transform { all -> for ((chat, ids) in all) emit(News.Gone(chat, ids)) },
    )

    private suspend fun said(message: Message): News? {
        if (message.out_ || message.send_mode == MessageSendMode.MODE_SILENT) return null
        val how = notifying.filterNotNull().first(); val chat = store.chat(message.chat_id).first().value ?: return null
        if (message.id <= (chat.dialog.read_max_id ?: 0) || (chat.dialog.unread_count ?: 0) == 0) return null
        val nudge = message.media?.nudge != null; val urgent = nudge && message.message?.trim() == URGENT; val direct = chat.person != null
        /** Written to the person, without their name in it. */
        suspend fun answers(): Boolean {
            // Chosen for one person's chat it means mentions and replies, and for all chats any message to oneself.
            if (direct && chat.dialog.notification_settings?.mode != DialogNotificationSettings.Mode.MODE_MENTIONS) return true
            if (message.reply_to_msg_id?.let { quoted(chat.id, it) }?.out_ == true) return true
            return chat.chat.parent_message_id?.let { id -> chat.chat.parent_chat_id?.let { quoted(it, id) } }?.out_ == true
        }
        val wanted = nudge && (urgent || mode(chat, how) != NotificationSettings.Mode.MODE_NONE) || when (mode(chat, how)) {
            NotificationSettings.Mode.MODE_NONE -> false
            NotificationSettings.Mode.MODE_ONLY_MENTIONS -> message.mentioned == true
            NotificationSettings.Mode.MODE_MENTIONS, NotificationSettings.Mode.MODE_IMPORTANT_ONLY -> message.mentioned == true || answers()
            else -> true
        }
        if (!wanted) return null
        // Who it was can take a while to find out, and the message can be gone by then.
        val from = someone(message.from_id); return if (store.messages(chat.id, setOf(message.id)).isEmpty()) null else News.Said(chat, message, from, urgent, how.silent == true && !urgent)
    }

    private suspend fun reacted(new: Reaction): News? {
        val me = store.me; if (new.user_id == me || clock() / 1000 - new.date > JUST_NOW) return null
        val how = notifying.value ?: return null; if (how.reactions != true) return null
        val chat = store.chat(new.chat_id).first().value ?: return null; val message = quoted(chat.id, new.message_id)?.takeIf { it.out_ } ?: return null
        return if (mode(chat, how) == NotificationSettings.Mode.MODE_NONE) null else News.Reacted(chat, message, someone(new.user_id), new.emoji, how.silent == true)
    }

    /** What is set for the chat counts first, or for the one that it is a thread of, and then what is set for all. */
    private suspend fun mode(chat: Listed, all: NotificationSettings): NotificationSettings.Mode {
        var at: Listed? = chat
        repeat(MOST_WITHIN) {
            when (at?.dialog?.notification_settings?.mode) {
                DialogNotificationSettings.Mode.MODE_ALL -> return NotificationSettings.Mode.MODE_ALL
                DialogNotificationSettings.Mode.MODE_MENTIONS -> return NotificationSettings.Mode.MODE_MENTIONS
                DialogNotificationSettings.Mode.MODE_NONE -> return NotificationSettings.Mode.MODE_NONE
                else -> at = at?.chat?.parent_chat_id?.let { store.chat(it).first().value }
            }
        }
        return all.mode ?: NotificationSettings.Mode.MODE_ALL
    }
    /** The message that is answered. If it isn't here, it is asked for. */
    private suspend fun quoted(chat: Long, id: Long): Message? = withTimeoutOrNull(SOON) { people.map { quoted(chat, setOf(id)) }.first { id in it }[id] }
    private suspend fun someone(id: Long): User? = withTimeoutOrNull(SOON) { people.map { users(setOf(id))[id] }.filterNotNull().first() }

    // ---- agents, and the buttons under messages ----

    private val _sessions = MutableStateFlow(emptyMap<Long, List<AgentSession>>())
    /** What agents do in a chat, as long as it is open. Nothing of this is stored. */
    val sessions: StateFlow<Map<Long, List<AgentSession>>> = _sessions.asStateFlow()

    /** What was said last wins, also when it comes first. */
    private fun sessions(chat: Long, new: List<AgentSession>, all: Boolean = false) = _sessions.update { before ->
        val old = before[chat].orEmpty().associateBy { it.id }; val latest = new.map { one -> old[one.id]?.takeIf { (it.state?.revision ?: 0) > (one.state?.revision ?: 0) } ?: one }; val names = latest.mapTo(HashSet()) { it.id }
        before + (chat to if (all) latest else old.values.filter { it.id !in names } + latest)
    }

    private suspend fun agents(chat: Long) = sessions(chat, engine.call(RpcCall(Method.GET_AGENT_SESSION_STATES, getAgentSessionStates = GetAgentSessionStatesInput(store.peer(chat)))).getAgentSessionStates?.sessions.orEmpty(), all = true)

    /** The bots in a chat, and what each can do there. */
    suspend fun bots(chat: Long): List<PeerBot> = engine.call(RpcCall(Method.GET_PEER_BOTS, getPeerBots = GetPeerBotsInput(store.peer(chat)))).getPeerBots!!.let { found -> store.put(found.bots.mapNotNull { it.bot }.map { it.copy(min = true) }); found.bots.sortedByDescending { it.bot?.id == found.suggested_bot_user_id } }
    private val _commands = MutableStateFlow(emptyMap<Long, List<PeerBotCommands>>())
    /** What can be asked of the bots in a chat with a word after a slash, as it was last heard. Whoever one talks to comes first. */
    val commands: StateFlow<Map<Long, List<PeerBotCommands>>> = _commands.asStateFlow()
    suspend fun askCommands(chat: Long) { val found = engine.call(RpcCall(Method.GET_PEER_BOT_COMMANDS, getPeerBotCommands = GetPeerBotCommandsInput(store.peer(chat)))).getPeerBotCommands!!.bots; _commands.update { it + (chat to found) } }

    /** How a bot is set in a chat, such as the model it uses. The bot itself says it, so it has to be there. */
    suspend fun settings(chat: Long, bot: Long): BotChatSettingsResponse = engine.call(RpcCall(Method.REQUEST_BOT_CHAT_SETTINGS, requestBotChatSettings = RequestBotChatSettingsInput(store.peer(chat), bot, SETTINGS))).requestBotChatSettings!!.response!!
    /** Changes one of them, or presses a button among them. [revision] is that of the settings on screen. Once only, as with the buttons under messages. */
    suspend fun set(chat: Long, bot: Long, item: String, value: BotChatSettingsValue?, revision: String): BotChatSettingsResponse =
        engine.call(RpcCall(Method.INVOKE_BOT_CHAT_SETTINGS_ITEM, invokeBotChatSettingsItem = InvokeBotChatSettingsItemInput(store.peer(chat), bot, SETTINGS, item, value, revision)), again = false).invokeBotChatSettingsItem!!.response!!

    /** Asks an agent to stop. That it did shows in [sessions]. */
    suspend fun stop(session: Long) { engine.call(RpcCall(Method.CONTROL_AGENT_SESSION, controlAgentSession = ControlAgentSessionInput(session, AgentSessionControl.AGENT_SESSION_CONTROL_STOP)), again = false) }

    private val answers = MutableStateFlow(emptyMap<Long, UpdateMessageActionAnswered>())

    /**
     * Presses a button that someone's bot put under a message, and waits for what it says. Null: it has nothing to say, or is
     * silent for long. Once only: pressed twice it could do twice what it does. The answer can be here before the server says which one it will be.
     */
    suspend fun press(chat: Long, message: Long, action: String, /** What was filled in, when it is a form that is sent. */ form: MessageFormSubmission? = null, /** The bot has it. */ taken: () -> Unit = {}): MessageActionResponseUi? {
        val id = engine.call(RpcCall(Method.INVOKE_MESSAGE_ACTION, invokeMessageAction = InvokeMessageActionInput(store.peer(chat), message, action, form)), again = false).invokeMessageAction?.interaction_id ?: 0
        taken(); if (id == 0L) return null
        val answer = withTimeoutOrNull(ANSWERS_WITHIN) { answers.first { id in it }.getValue(id) }; answers.update { it - id }
        return answer?.ui
    }

    /** Tells the others in the chat. Whoever calls does so again every few seconds. */
    suspend fun typing(chat: Long, what: ComposeAction) { engine.call(RpcCall(Method.SEND_COMPOSE_ACTION, sendComposeAction = SendComposeActionInput(store.peer(chat), what)), again = false) }

    // ---- what the person does with a chat ----
    // All of it shows at once. These return when it is stored, and throw when it came to nothing: then everything is as it was.

    private val turns = ConcurrentHashMap<Long, Mutex>()

    /** [bucket] is where the change is kept. Null: nowhere, such as a reaction. */
    private suspend fun wish(wish: Wish, bucket: Bucket?, ask: suspend () -> List<Update>) {
        // Those that are stored aren't needed any more once every screen has read it.
        wishes.update { it.filter { old -> old.stored > store.at - 50 } + wish }
        try {
            val began = clock()
            // In the order they were done, or the first of two opposite ones could reach the server last.
            val updates = turns.getOrPut(wish.chat) { Mutex() }.withLock {
                // The one before it may have waited for a connection in vain, and this one with it.
                if (engine.link.value != Link.Online && clock() - began >= WAITED_ENOUGH) throw ConnectionLost()
                ask()
            }
            if (bucket != null) engine.changed(bucket, updates) else engine.stored(updates)
            // As a new one: whoever read the stored change before this hears that it isn't needed any more.
            val stored = wish.stored(store.at); wishes.update { all -> all.map { if (it === wish) stored else it } }
        } catch (trouble: Throwable) { wishes.update { it - wish }; throw trouble }
    }

    /** How the store takes a chat and its dialog as they are now. */
    private fun now(chat: Chat?, dialog: Dialog?, user: User? = null) = listOf(Update(chat_open = UpdateChatOpen(chat, dialog, user)))

    /** Into the main list, or out of it. */
    suspend fun open(chat: Long, open: Boolean) = wish(Wish(chat, dialog = { if (open) it.copy(open_ = true, archived = false) else it.copy(open_ = false, pinned = false) }), Bucket.Account) {
        val peer = store.peer(chat)
        // A pinned one would stay at the top of the other lists.
        if (!open && store.chat(chat).first().value?.pinned == true) engine.call(RpcCall(Method.UPDATE_DIALOG_ORDER, updateDialogOrder = UpdateDialogOrderInput(peer, pinned = false)))
        engine.call(RpcCall(Method.UPDATE_DIALOG_OPEN, updateDialogOpen = UpdateDialogOpenInput(peer, open))); emptyList()
    }

    suspend fun archive(chat: Long, archived: Boolean) = wish(Wish(chat, dialog = { it.copy(archived = archived) }), Bucket.Account) {
        engine.call(RpcCall(Method.UPDATE_DIALOG_ARCHIVED, updateDialogArchived = UpdateDialogArchivedInput(store.peer(chat), archived))).updateDialogArchived!!.updates
    }

    /** The server opens what is pinned. */
    suspend fun pin(chat: Long, pinned: Boolean) = wish(Wish(chat, dialog = { if (pinned) it.copy(pinned = true, open_ = true, archived = false) else it.copy(pinned = false) }), Bucket.Account) {
        engine.call(RpcCall(Method.UPDATE_DIALOG_ORDER, updateDialogOrder = UpdateDialogOrderInput(store.peer(chat), pinned = pinned))); emptyList()
    }

    /** Up to a message, or all of it. */
    suspend fun read(chat: Long, upTo: Long? = null) {
        val newest = store.chat(chat).first().value?.newest?.id; val all = upTo == null || newest != null && upTo >= newest
        wish(Wish(chat, dialog = { it.copy(unread_mark = false, unread_count = if (all) 0 else it.unread_count, read_max_id = maxOf(it.read_max_id ?: 0, upTo ?: newest ?: 0)).let { new -> if (upTo == null) new.copy(unread_mentions_count = 0, unread_reactions_count = 0) else new } }), Bucket.Account) {
            // Without looking at it, what was meant for the person is over as well.
            engine.call(RpcCall(Method.READ_MESSAGES, readMessages = ReadMessagesInput(store.peer(chat), max_id = upTo, read_activity = if (upTo == null) true else null))).readMessages!!.updates
        }
    }

    suspend fun unread(chat: Long) = wish(Wish(chat, dialog = { it.copy(unread_mark = true) }), Bucket.Account) {
        engine.call(RpcCall(Method.MARK_AS_UNREAD, markAsUnread = MarkAsUnreadInput(store.peer(chat)))).markAsUnread!!.updates
    }

    suspend fun mute(chat: Long, muted: Boolean) = notify(chat, DialogNotificationSettings.Mode.MODE_NONE.takeIf { muted })
    /** What the person wants to hear of from this chat. Null: as everywhere else. */
    suspend fun notify(chat: Long, mode: DialogNotificationSettings.Mode?) {
        val setting = mode?.let { DialogNotificationSettings(it) }
        wish(Wish(chat, dialog = { it.copy(notification_settings = setting) }), Bucket.Account) {
            engine.call(RpcCall(Method.UPDATE_DIALOG_NOTIFICATION_SETTINGS, updateDialogNotificationSettings = UpdateDialogNotificationSettingsInput(store.peer(chat), setting))).updateDialogNotificationSettings!!.updates
        }
    }

    suspend fun follow(chat: Long, on: Boolean) {
        val mode = if (on) DialogFollowMode.FOLLOWING else DialogFollowMode.UNFOLLOWED
        wish(Wish(chat, dialog = { it.copy(follow_mode = mode) }), Bucket.Account) {
            engine.call(RpcCall(Method.UPDATE_DIALOG_FOLLOW_MODE, updateDialogFollowMode = UpdateDialogFollowModeInput(store.peer(chat), mode))).updateDialogFollowMode!!.updates
        }
    }

    /** [emoji]: empty for none. */
    suspend fun rename(chat: Long, title: String, emoji: String) = wish(Wish(chat, info = { it.copy(title = title, emoji = emoji.ifEmpty { null }, untitled = false) }), Bucket.Chat(chat)) {
        engine.call(RpcCall(Method.UPDATE_CHAT_INFO, updateChatInfo = UpdateChatInfoInput(chat, title, emoji))); emptyList()
    }

    /** Whether everyone in its space can read it. Nobody but the person is left in one that isn't open to all any more. */
    suspend fun visible(chat: Long, toAll: Boolean) {
        val me = store.self.first { it != null }!!.id
        engine.call(RpcCall(Method.UPDATE_CHAT_VISIBILITY, updateChatVisibility = UpdateChatVisibilityInput(chat, toAll, if (toAll) emptyList() else listOf(InputChatParticipant(user_id = me)))))
        engine.changed(Bucket.Chat(chat), emptyList()); if (!toAll) askMembers(chat)
    }

    /** Until the connection is lost: nobody says it when it changes. */
    private val leads = ConcurrentHashMap<Long, Boolean>()
    /** Whether the person looks after this space, and so can take away what others wrote in it. */
    suspend fun leads(space: Long): Boolean = leads[space] ?: run {
        val me = store.self.first { it != null }!!.id
        engine.call(RpcCall(Method.GET_SPACE_MEMBERS, getSpaceMembers = GetSpaceMembersInput(space))).getSpaceMembers!!.members.any { it.user_id == me && it.role in LEADS }.also { leads[space] = it }
    }

    /** Someone who isn't on Inline yet, by email. The chat with them. */
    suspend fun invite(email: String): Long {
        val found = engine.call(RpcCall(Method.INVITE_TO_INLINE, inviteToInline = InviteToInlineInput(email = email)), again = false).inviteToInline!!
        engine.stored(now(found.chat, found.dialog, found.user)); return found.chat!!.id
    }

    /** For everybody. */
    suspend fun delete(chat: Long) {
        engine.call(RpcCall(Method.DELETE_CHAT, deleteChat = DeleteChatInput(store.peer(chat))))
        engine.stored(listOf(Update(delete_chat = UpdateDeleteChat(Peer(chat = PeerChat(chat))))))
    }

    /** A new thread with only the person in it, in a space or outside of all. Its number. */
    suspend fun create(space: Long? = null): Long {
        val me = store.self.first { it != null }!!.id
        val made = engine.call(RpcCall(Method.CREATE_CHAT, createChat = CreateChatInput(space_id = space, participants = listOf(InputChatParticipant(user_id = me)))), again = false).createChat!!
        engine.stored(now(made.chat, made.dialog)); val chat = made.chat!!.id
        if (made.dialog?.open_ != true) open(chat, true)
        return chat
    }

    /** One that was made, never named, and never written in goes again when the person leaves it. [begun]: something is written that wasn't sent. */
    suspend fun tidy(chat: Long, begun: () -> Boolean = { false }) {
        if (begun() || !empty(chat)) return
        // Someone else can have written in it, and this phone doesn't know yet. Only the server can say that it is empty.
        val there = engine.call(RpcCall(Method.GET_CHAT, getChat = GetChatInput(store.peer(chat))), again = false).getChat?.chat ?: return
        // Nor is it only ours any more when someone was added on another device.
        val me = store.self.first()?.id; if (askMembers(chat).any { it.person.id != me }) return
        if ((there.last_msg_id ?: 0L) == 0L && !begun() && empty(chat)) delete(chat)
    }

    private suspend fun empty(chat: Long): Boolean {
        val now = store.chat(chat).first().value ?: return false
        return now.chat.untitled == true && now.chat.parent_message_id == null && now.newest == null && now.chat.created_by == store.self.first()?.id && store.heldFrom(chat) == 0L && store.lines(chat, 1).first().value.lines.isEmpty()
    }

    /** The chat with someone. The server makes one if there is none. */
    suspend fun direct(person: Long): Long = store.direct(person) ?: engine.call(RpcCall(Method.GET_CHAT, getChat = GetChatInput(InputPeer(user = InputPeerUser(person))))).getChat!!.let { found ->
        engine.stored(now(found.chat, found.dialog, found.user)); found.chat!!.id
    }

    /** The thread under a message. It is made when someone opens it for the first time. */
    suspend fun thread(chat: Long, message: Message): Long = message.replies?.chat_id ?: engine.call(RpcCall(Method.CREATE_SUBTHREAD, createSubthread = CreateSubthreadInput(chat, parent_message_id = message.id))).createSubthread!!.let { made ->
        engine.stored(now(made.chat, made.dialog) + listOfNotNull(made.anchor_message?.let { Update(edit_message = UpdateEditMessage(it)) })); made.chat!!.id
    }

    /** A chat that a link leads to, which this phone may not have. False: there is none, or it isn't for this person to be in. */
    suspend fun find(chat: Long): Boolean {
        if (store.chat(chat).first().value != null) return true
        val found = try { engine.call(RpcCall(Method.GET_CHAT, getChat = GetChatInput(InputPeer(chat = InputPeerChat(chat))))).getChat!! } catch (refusal: Refusal) { if (refusal.passing) throw refusal; return false }
        // One that only a bot of theirs is in can be read and nothing else, and the server gives no dialog for it.
        if (found.read_only_via_bot_user_id != null || found.chat == null) return false
        engine.stored(now(found.chat, found.dialog, found.user)); return true
    }

    /** Out of a chat that others go on with. */
    suspend fun leave(chat: Long) { remove(chat, store.self.first { it != null }!!.id); engine.stored(listOf(Update(user_removed_from_chat = UpdateUserRemovedFromChat(chat)))) }
    /** Into a space, or, without one, out of all. The server takes only threads that nobody else can find, and whose people are all in that space. */
    suspend fun move(chat: Long, space: Long?) { engine.call(RpcCall(Method.MOVE_THREAD, moveThread = MoveThreadInput(chat, space))).moveThread?.chat?.let { engine.stored(listOf(Update(chat_moved = UpdateChatMoved(it, new_space_id = space)))) } }

    // ---- spaces ----

    /** Someone in a space. */
    class Mate(val person: User, val role: SpaceMember.Role) { val leads get() = role in LEADS }
    suspend fun mates(space: Long): List<Mate> {
        val found = engine.call(RpcCall(Method.GET_SPACE_MEMBERS, getSpaceMembers = GetSpaceMembersInput(space))).getSpaceMembers!!; val people = found.users.associateBy { it.id }; store.put(found.users.map { it.copy(min = true) })
        return found.members.map { Mate(people[it.user_id] ?: User(id = it.user_id), it.role ?: SpaceMember.Role.MEMBER) }
    }
    /** Into one that is open to all, by its public name. */
    suspend fun joinPublic(name: String): Space = joined(engine.call(RpcCall(Method.JOIN_PUBLIC_SPACE, joinPublicSpace = JoinPublicSpaceInput(name))).joinPublicSpace!!.let { UpdateJoinSpace(it.space, it.member) })
    /** Into one that someone gave the person an invitation to. */
    suspend fun joinInvited(token: String): Space = joined(engine.call(RpcCall(Method.JOIN_SPACE_BY_INVITE_TOKEN, joinSpaceByInviteToken = JoinSpaceByInviteTokenInput(token))).joinSpaceByInviteToken!!.let { UpdateJoinSpace(it.space, it.member) })
    private suspend fun joined(it: UpdateJoinSpace, also: List<Update> = emptyList()): Space { engine.stored(listOf(Update(join_space = it)) + also); return it.space!! }
    suspend fun createSpace(name: String): Space = engine.call(RpcCall(Method.CREATE_SPACE, createSpace = CreateSpaceInput(name)), again = false).createSpace!!.let { made -> joined(UpdateJoinSpace(made.space, made.member), if (made.chat != null) now(made.chat, made.dialog) else emptyList()) }
    /** Someone on Inline, or anybody with an [email]. */
    suspend fun invite(space: Long, person: Long? = null, email: String? = null) {
        val made = engine.call(RpcCall(Method.INVITE_TO_SPACE, inviteToSpace = InviteToSpaceInput(space_id = space, role = SpaceMemberRole(member = SpaceMemberOptions(can_access_public_chats = true)), user_id = person, email = email)), again = false).inviteToSpace!!
        store.put(listOfNotNull(made.user?.copy(min = true)))
    }
    /** An address that lets whoever has it into a space, and up to when. */
    class Invitation(val address: String, val until: Long?)
    /** Only those who look after the space may know. Null: there is none. */
    suspend fun invitation(space: Long): Invitation? = engine.call(RpcCall(Method.GET_SPACE_INVITE_LINK, getSpaceInviteLink = GetSpaceInviteLinkInput(space))).getSpaceInviteLink!!.link?.let { Invitation(it.url, it.expires_at) }
    /** Turns it on or off. After that, one that was given to someone before leads nowhere. */
    suspend fun invitation(space: Long, on: Boolean): Invitation? = engine.call(RpcCall(Method.SET_SPACE_INVITE_LINK_ENABLED, setSpaceInviteLinkEnabled = SetSpaceInviteLinkEnabledInput(space, on))).setSpaceInviteLinkEnabled!!.link?.let { Invitation(it.url, it.expires_at) }
    /** Its chats go with it, and what is in them. */
    suspend fun leaveSpace(space: Long) { engine.call(RpcCall(Method.LEAVE_SPACE, leaveSpace = LeaveSpaceInput(space))); left(space) }
    /** For everybody. */
    suspend fun deleteSpace(space: Long) { engine.call(RpcCall(Method.DELETE_SPACE, deleteSpace = DeleteSpaceInput(space))); left(space) }
    private suspend fun left(space: Long) = engine.stored(listOf(Update(space_member_delete = UpdateSpaceMemberDelete(space_id = space, user_id = store.self.first { it != null }!!.id))))

    // ---- people in it ----

    private val rooms = MutableStateFlow(emptyMap<Long, List<Member>>())
    /** As they were last asked for. They aren't stored. */
    fun members(chat: Long): List<Member>? = rooms.value[chat]
    suspend fun askMembers(chat: Long): List<Member> {
        val found = engine.call(RpcCall(Method.GET_CHAT_PARTICIPANTS, getChatParticipants = GetChatParticipantsInput(chat))).getChatParticipants!!
        val people = found.users.associateBy { it.id }; store.put(found.users.map { it.copy(min = true) })
        return found.participants.map { Member(people[it.user_id] ?: User(id = it.user_id), it.date) }.also { all -> rooms.update { it + (chat to all) } }
    }
    suspend fun add(chat: Long, person: Long) { engine.call(RpcCall(Method.ADD_CHAT_PARTICIPANT, addChatParticipant = AddChatParticipantInput(chat, person))) }
    suspend fun remove(chat: Long, person: Long) { engine.call(RpcCall(Method.REMOVE_CHAT_PARTICIPANT, removeChatParticipant = RemoveChatParticipantInput(chat, person))) }

    // ---- what the person does with messages ----

    /** [kept]: what isn't in words, such as who is mentioned where in [text]. */
    suspend fun edit(chat: Long, message: Long, text: String, kept: MessageEntities? = null) = wish(Wish(chat, message = { it.copy(message = text, entities = kept, block_content = null) }, messages = setOf(message)), Bucket.Chat(chat)) {
        engine.call(RpcCall(Method.EDIT_MESSAGE, editMessage = EditMessageInput(message, store.peer(chat), text, entities = kept, parse_markdown = true))).editMessage!!.updates
    }

    suspend fun delete(chat: Long, messages: Set<Long>) = wish(Wish(chat, message = { null }, messages = messages), Bucket.Chat(chat)) {
        engine.call(RpcCall(Method.DELETE_MESSAGES, deleteMessages = DeleteMessagesInput(messages.toList(), store.peer(chat)))).deleteMessages!!.updates
    }

    /** For everybody in the chat. */
    suspend fun pinMessage(chat: Long, message: Long, pinned: Boolean) {
        val updates = engine.call(RpcCall(Method.PIN_MESSAGE, pinMessage = PinMessageInput(store.peer(chat), message, unpin = !pinned))).pinMessage!!.updates
        updates.firstNotNullOfOrNull { it.pinned_messages }?.let { new -> _pins.update { it + (chat to new.message_ids) } }; engine.stored(updates)
    }

    /** For everybody in the chat. */
    suspend fun unpinAll(chat: Long) {
        val updates = engine.call(RpcCall(Method.UNPIN_ALL_MESSAGES, unpinAllMessages = UnpinAllMessagesInput(store.peer(chat)))).unpinAllMessages!!.updates
        _pins.update { it + (chat to emptyList()) }; engine.stored(updates)
    }

    /** With an emoji, or without the one that is there from the same person. */
    suspend fun react(chat: Long, message: Long, emoji: String, on: Boolean) {
        val me = store.self.first { it != null }!!.id
        fun others(it: Message) = it.reactions?.reactions.orEmpty().filterNot { r -> r.user_id == me && r.emoji == emoji }
        wish(Wish(chat, message = { it.copy(reactions = MessageReactions(others(it) + if (on) listOf(Reaction(emoji, me, message, chat, clock() / 1000)) else emptyList())) }, messages = setOf(message)), null) {
            if (on) engine.call(RpcCall(Method.ADD_REACTION, addReaction = AddReactionInput(emoji, message, store.peer(chat)))).addReaction!!.updates
            else engine.call(RpcCall(Method.DELETE_REACTION, deleteReaction = DeleteReactionInput(emoji, store.peer(chat), message))).deleteReaction!!.updates
        }
    }

    /** Says to everyone in the chat that the person has seen to a message, or takes that back. */
    suspend fun ack(chat: Long, message: Long, on: Boolean) {
        val me = store.self.first { it != null }!!.id
        wish(Wish(chat, message = { it.with(MessageAck(message, me, Long.MAX_VALUE, cleared = !on)) }, messages = setOf(message)), Bucket.Chat(chat)) {
            var known = store.messages(chat, setOf(message))[message]?.states?.find { it.user_id == me }?.revision ?: 0
            repeat(3) {
                val updates = engine.call(RpcCall(Method.ACKNOWLEDGE_MESSAGES, acknowledgeMessages = AcknowledgeMessagesInput(store.peer(chat), clear = !on, expected_revision = known, message_id = message))).acknowledgeMessages!!.updates
                // The server takes it only from someone who knows how it stands. It was changed on another device, or a moment ago here, and the answer says to what.
                val now = updates.firstNotNullOfOrNull { it.acknowledgement?.message_ack }
                if (now == null || now.cleared == !on || now.revision == known) return@wish updates
                known = now.revision
            }
            throw NoAnswer()
        }
    }

    /** Thrown away before it was sent. */
    suspend fun discard(line: Long) = store.discard(line)

    // ---- looking for something ----

    suspend fun people(words: String): List<User> = engine.call(RpcCall(Method.SEARCH_USERS, searchUsers = SearchUsersInput(words, limit = 20))).searchUsers!!.users.distinctBy { it.id }.also { found -> store.put(found.map { it.copy(min = true) }) }

    suspend fun messages(words: String, chat: Long? = null): List<Found> =
        engine.call(RpcCall(Method.SEARCH_MESSAGES_GLOBAL, searchMessagesGlobal = SearchMessagesGlobalInput(words, peer_id = chat?.let { store.peer(it) }, limit = 30, include_archived = true))).searchMessagesGlobal!!.hits.distinctBy { it.chat_id to it.message_id }.map { hit ->
            val part = hit.excerpts.firstOrNull(); Found(hit.chat_id, hit.message_id, hit.from_user_id, hit.date, part?.text.orEmpty(), part?.highlights.orEmpty().map { it.offset until it.offset + it.length })
        }

    /** The messages of a chat that have something of that kind, the newest first. [before]: older than this one. */
    suspend fun with(chat: Long, what: SearchMessagesFilter, before: Long? = null): List<Message> =
        engine.call(RpcCall(Method.SEARCH_MESSAGES, searchMessages = SearchMessagesInput(store.peer(chat), limit = PAGE, offset_id = before, filter = what))).searchMessages!!.messages

    // ---- the account ----

    suspend fun rename(first: String, last: String) { store.put(listOfNotNull(engine.call(RpcCall(Method.UPDATE_PROFILE, updateProfile = UpdateProfileInput(first, last))).updateProfile!!.user)) }
    /** Some words about the person, or none. */
    suspend fun about(words: String) { store.put(listOfNotNull(engine.call(RpcCall(Method.UPDATE_PROFILE, updateProfile = UpdateProfileInput(bio = words))).updateProfile!!.user)) }
    /** As the server would write it, and whether the person can have it. */
    suspend fun username(name: String): Pair<String, UsernameAvailability> = engine.call(RpcCall(Method.CHECK_USERNAME, checkUsername = CheckUsernameInput(name))).checkUsername!!.let { it.username to it.availability }
    suspend fun takeUsername(name: String) { store.put(listOfNotNull(engine.call(RpcCall(Method.CHANGE_USERNAME, changeUsername = ChangeUsernameInput(name))).changeUsername!!.user)) }
    /** A picture of the person, as JPEG. Null: none. */
    suspend fun face(photo: File?) {
        val named = photo?.let { porter.bring(number(), MessageMedia(photo = MessagePhoto(Photo(format = Photo.Format.FORMAT_JPEG))), it, null) {}.file_unique_id }.orEmpty()
        store.put(listOfNotNull(engine.call(RpcCall(Method.SET_PROFILE_PHOTO, setProfilePhoto = SetProfilePhotoInput(named))).setProfilePhoto!!.user))
    }
    /** Where the person is signed in. This phone is the current one. */
    suspend fun sessions(): List<AccountSession> = engine.call(RpcCall(Method.GET_SESSIONS, getSessions = GetSessionsInput())).getSessions!!.sessions
    suspend fun end(session: Long) { engine.call(RpcCall(Method.REVOKE_SESSION, revokeSession = RevokeSessionInput(session))) }

    // ---- sending ----

    /**
     * On screen at once, and sent when there is a connection, also after the app was closed. It isn't lost when the caller
     * goes away. Each of [parcels] is a message of its own, and the words go with the first. Photos and videos that are
     * sent together are shown as one, and so are other files.
     */
    suspend fun send(chat: Long, text: String, replyTo: Long? = null, parcels: List<Parcel> = emptyList(), /** Who is mentioned in it, where the words themselves don't say so. */ mentions: MessageEntities? = null, /** Nobody's phone rings. */ silent: Boolean = false, /** Messages of another chat that come after it. */ onward: From? = null) {
        val others = onward?.let { copies(it, originals(it)) }.orEmpty()
        withContext(NonCancellable) { send(chat, text, replyTo, parcels, mentions, silent, others) }
    }

    /** Messages of a chat, by their IDs. */
    class From(val chat: Long, val messages: Collection<Long>)

    /** Copies messages into another chat, in the order they were written. They are on screen there at once, and wait their turn like what is written there. */
    suspend fun forward(chat: Long, messages: Collection<Long>, to: Long) = forward(chat, messages, listOf(to))
    /** Into several. All of them get it, or, when the messages can't be had, none. */
    suspend fun forward(chat: Long, messages: Collection<Long>, to: List<Long>) { val of = From(chat, messages); val all = originals(of); withContext(NonCancellable) { for (one in to) send(one, "", null, emptyList(), null, false, copies(of, all)) } }

    private suspend fun originals(of: From): List<Message> {
        val from = store.peer(of.chat); val ids = of.messages.toSortedSet(); val here = store.messages(of.chat, ids); val away = ids - here.keys
        // Such as one that was found far back in the chat.
        val found = if (away.isEmpty()) emptyList() else (withTimeoutOrNull(SOON) { engine.call(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(from, away.toList()))) } ?: throw ConnectionLost()).getMessages!!.messages
        return (here.values + found).sortedBy { it.id }.ifEmpty { throw Gone() }
    }
    private suspend fun copies(of: From, all: List<Message>): List<Letter> { val from = store.peer(of.chat); val batch = number()
        return all.map { Letter(SendMessageInput(random_id = number()), onward = Onward(from, it.onward(batch, own = it.out_ && from.user != null && from.user?.user_id != store.me), batch)) }
    }

    private suspend fun send(chat: Long, text: String, replyTo: Long?, parcels: List<Parcel>, mentions: MessageEntities?, silent: Boolean, others: List<Letter>) {
        val peer = store.peer(chat); val now = clock() / 1000; val words = text.ifEmpty { null }; val mode = if (silent) MessageSendMode.MODE_SILENT else null
        if (parcels.isEmpty()) return store.enqueue(chat, now, listOfNotNull(if (words == null && others.isNotEmpty()) null else Letter(SendMessageInput(peer, text, replyTo, number(), entities = mentions, parse_markdown = true, send_mode = mode))) + others)
        // What can be looked at first, and then the rest. Each in the order it was picked.
        val groups = parcels.groupBy { if (it.media.voice != null) 2 else if (it.media.document != null) 1 else 0 }.toSortedMap().flatMap { (kind, all) -> all.chunked(if (kind == 2) 1 else MOST_TOGETHER) }
        val all = groups.flatMap { some -> val group = if (some.size > 1) random.nextLong(1, Long.MAX_VALUE) else null; some.map { Triple(number(), it, group) } }
        outbox.take(all.map { (number, parcel) -> number to parcel }) { media ->
            store.enqueue(chat, now, all.mapIndexed { i, (number, _, group) -> Letter(SendMessageInput(peer, words.takeIf { i == 0 }, replyTo.takeIf { i == 0 }, number, entities = mentions.takeIf { i == 0 }, parse_markdown = true, send_mode = mode, grouped_id = group), media[i]) } + others)
        }
    }

    /** Gives someone a poke. It is a message that has nothing in it but that. */
    suspend fun nudge(chat: Long) = withContext(NonCancellable) { store.enqueue(chat, clock() / 1000, listOf(Letter(SendMessageInput(store.peer(chat), NUDGE, null, number(), media = InputMedia(nudge = InputMediaNudge()))))) }

    /** Above every message ID, so that a line's key is never both. */
    private fun number() = (1L shl 62) + random.nextLong(1L shl 62)

    suspend fun retry(line: Long) = store.failed(line, false)

    /** One after the other in each chat, in the order they were written. The chats don't wait for each other. */
    private suspend fun deliver() = coroutineScope {
        val chats = HashSet<Long>()
        store.outgoingChanges.collect {
            stubbornly { for (chat in store.toSend()) if (chats.add(chat)) launch { store.outgoingChanges.collect { stubbornly { while (true) deliver(store.toSend(chat) ?: break) } } } }
        }
    }

    /** Whether something that was written isn't sent yet. What failed for good doesn't count. */
    val waiting: Flow<Boolean> get() = store.waiting
    /** The chats with something in them that couldn't be sent, and waits for the person. */
    val stuck: Flow<Set<Long>> get() = store.stuck

    private val _uploads = MutableStateFlow(emptyMap<Long, Float>())
    /** How much of its file the server has, for the lines that are being brought there: from 0 to 1. */
    val uploads: StateFlow<Map<Long, Float>> = _uploads.asStateFlow()
    private val porter = Uploads(engine, outbox.disk, clock, random)

    /** Two at a time, in the order they were written. The messages wait for them. */
    private suspend fun upload() = coroutineScope {
        val going = HashMap<Long, Job>(); val room = Semaphore(2)
        stubbornly { store.abandon(clock() / 1000 - ABANDONED_AFTER) }
        store.outgoingChanges.collect {
            stubbornly {
                val rows = store.toUpload(); val there = rows.mapTo(HashSet()) { it.random }
                going.entries.removeAll { (number, job) -> (number !in there).also { if (it) job.cancel() } }
                for (row in rows) if (row.random !in going) going[row.random] = launch { room.withPermit { upload(row) } }
                outbox.tidy { store.outgoing() }
            }
        }
    }

    private suspend fun upload(row: OutgoingRow) {
        val number = row.random; val media = row.letter().file!!; val file = outbox.file(number); val first = outbox.first(number)
        try {
            val here = porter.bring(number, media, file, first) { part -> _uploads.update { it + (number to part) } }
            val named = here.named() ?: throw NotTaken()
            outbox.arrived(Arrived(file, first, media, here)); stubbornly { store.uploaded(number, named) }
        } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
            problem(trouble); stubbornly { store.failed(number, true) }
        } finally { _uploads.update { it - number } }
    }

    /** One message, or those that go on together: again until the server has it or says no for good. */
    private suspend fun deliver(row: OutgoingRow) {
        val batch = row.letter().onward?.batch; var tries = 0
        while (true) {
            try {
                engine.link.first { it == Link.Online }
                return if (batch == null) hand(row) else carry(row.chat, batch)
            } catch (_: ConnectionLost) { delay(1_000) } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                problem(trouble)
                val refusal = trouble as? Refusal
                // Being too fast passes for sure. Whatever else can pass may also be about this very message, and there can be others waiting. That shows after five minutes.
                if (refusal?.code != RpcError.Code.RATE_LIMIT && (++tries == TRIES || refusal?.passing == false)) return stubbornly { for (one in if (batch == null) listOf(row) else store.batch(row.chat, batch)) store.failed(one.random, true) }
                delay(maxOf(minOf(3 * maxOf(tries, 1), 30), refusal?.retryAfterSeconds ?: 0) * 1000L)
            }
        }
    }

    private suspend fun hand(row: OutgoingRow) {
        // It can have been thrown away while there was no connection.
        if (!store.waits(row.random)) return
        // Sending the same number twice is one message, so a lost answer is no reason to hold back. Each time only after another look above.
        val updates = engine.call(RpcCall(Method.SEND_MESSAGE, sendMessage = row.letter().input), again = false).sendMessage?.updates.orEmpty()
        val named = updates.filter { it.update_message_id?.random_id == row.random }
        if (named.isEmpty()) return stubbornly { store.failed(row.random, true) }
        store.store(listOf(Step(null, 0, 0, named))); engine.answered(updates)
    }

    /**
     * Messages of another chat. They have no number by which the server knows a second try, so before one we look whether
     * the first came through: its answer can be lost, or the app was ended while it waited for that.
     */
    private suspend fun carry(chat: Long, batch: Long) {
        var rows = store.batch(chat, batch); if (rows.isEmpty()) return
        val after = rows.firstNotNullOfOrNull { it.letter().onward!!.after }
        // The chat's newest is asked for: after a time without a connection, more is there than this phone knows.
        if (after == null) store.asked(rows, page(chat, null, 1).maxOfOrNull { it.id } ?: 0) else {
            if (name(rows, look(chat, after, rows), sure = false)) settle()
            // One that is tried again meanwhile wasn't looked for. Its turn comes after these.
            val seen = rows.mapTo(HashSet()) { it.random }; rows = store.batch(chat, batch).filter { it.random in seen }; if (rows.isEmpty()) return
        }
        val updates = try {
            engine.call(RpcCall(Method.FORWARD_MESSAGES, forwardMessages = ForwardMessagesInput(rows.first().letter().onward!!.from, rows.map { it.letter().onward!!.copy.id }, store.peer(chat))), again = false).forwardMessages!!.updates
        } catch (refusal: Refusal) { if (!refusal.passing) store.asked(rows, null); throw refusal }
        name(rows, updates.mapNotNull { it.new_message?.message }, sure = true); engine.answered(updates)
        // Deleted before the server came to it. The others have an ID now, or are gone from here.
        for (row in rows) store.failed(row.random, true)
    }

    /** Says which message each of them became. [sure]: [made] is the answer, and nothing else can be among it. */
    private suspend fun name(rows: List<OutgoingRow>, made: List<Message>, sure: Boolean): Boolean {
        val copies = rows.map { it.letter().onward!!.copy }; val pairs = pairs(copies, made, sure); if (pairs.isEmpty()) return false
        for ((i, one) in pairs) outbox.copied(copies[i], one)
        store.store(listOf(Step(null, 0, 0, pairs.map { (i, one) -> Update(update_message_id = UpdateMessageId(one.id, rows[i].random)) }))); return true
    }

    /** One's own messages in the chat after that one, the oldest first. The server can still be at it, so until all of [rows] are there or no more come. */
    private suspend fun look(chat: Long, after: Long, rows: List<OutgoingRow>): List<Message> {
        val copies = rows.map { it.letter().onward!!.copy }; var before = -1
        while (true) {
            val all = ArrayList<Message>(); var from: Long? = null
            while (true) {
                val page = page(chat, from, MOST_MESSAGES)
                all += page; from = page.minOfOrNull { it.id } ?: break; if (from <= after + 1 || all.size >= MOST_BACK) break
            }
            val own = all.filter { it.id > after && it.out_ }.sortedBy { it.id }
            if (own.size == before || pairs(copies, own, sure = false).size == copies.size) return own
            before = own.size; delay(STILL_COPYING)
        }
    }
    private suspend fun page(chat: Long, before: Long?, most: Int): List<Message> =
        engine.call(RpcCall(Method.GET_CHAT_HISTORY, getChatHistory = GetChatHistoryInput(store.peer(chat), limit = most, mode = if (before == null) GetChatHistoryMode.HISTORY_MODE_LATEST else GetChatHistoryMode.HISTORY_MODE_OLDER, before_id = before))).getChatHistory!!.messages

    /**
     * A sent message comes back among the changes of its chat. If it was sent earlier and only the answer got lost, that
     * change can be behind us already, so we ask for the message itself. It can also have been deleted since.
     */
    private suspend fun settle() = stubbornly {
        for (row in store.named()) stubbornly {
            while (!store.asking(row.chat) { asked ->
                val found = try {
                    engine.call(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(store.peer(row.chat), listOf(row.message!!)))).getMessages!!
                } catch (refusal: Refusal) { if (refusal.passing) throw refusal else GetMessagesResult() }
                store.settle(asked, row, found)
            }) delay(1_000)
        }
    }

    /** Again until it works, or until the server says no for good. */
    private suspend fun stubbornly(work: suspend () -> Unit) {
        var wait = 2_000L
        while (true) {
            try { return work() } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                if (trouble is Refusal && !trouble.passing) return
                if (trouble !is ConnectionLost) problem(trouble)
                delay(wait); wait = minOf(wait * 2, 60_000)
            }
        }
    }

    private companion object {
        const val PAGE = 50
        const val TRIES = 15
        const val SOON = 8_000L
        /** Longer than the server takes from one copy to the next. */
        const val STILL_COPYING = 8_000L
        /** The server takes no more in one call. */
        const val MOST_PEOPLE = 50
        const val MOST_MESSAGES = 100
        const val MESSAGE_COMES_BACK = 10_000L
        const val STILL_DOING = 6_000L
        const val WAITED_ENOUGH = 30_000L
        /** The server shows no more as one. */
        const val MOST_TOGETHER = 10
        const val MOST_BACK = 2_000
        const val ANSWERS_WITHIN = 120_000L
        /** The form of a bot's settings that we can show. */
        const val SETTINGS = 1
        const val NUDGE = "👋"
        const val URGENT = "🚨"
        /** In seconds. */
        const val JUST_NOW = 120
        /** Threads in threads. */
        const val MOST_WITHIN = 8
        /** In seconds. */
        const val ABANDONED_AFTER = 7 * 86_400L
        val LEADS = setOf(chat.inline.protocol.Member.Role.OWNER, chat.inline.protocol.Member.Role.ADMIN)
    }
}
