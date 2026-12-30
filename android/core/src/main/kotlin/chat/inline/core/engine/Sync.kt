package chat.inline.core.engine

import chat.inline.protocol.ChatListOffset
import chat.inline.protocol.ChatListOrder
import chat.inline.protocol.GetChatInput
import chat.inline.protocol.GetChatsInput
import chat.inline.protocol.GetChatsResult
import chat.inline.protocol.GetMeInput
import chat.inline.protocol.GetMessagesInput
import chat.inline.protocol.GetSpaceInput
import chat.inline.protocol.GetUpdatesInput
import chat.inline.protocol.GetUpdatesResult
import chat.inline.protocol.GetUpdatesStateInput
import chat.inline.protocol.GetUpdatesStateResult
import chat.inline.protocol.InputPeer
import chat.inline.protocol.InputPeerChat
import chat.inline.protocol.Method
import chat.inline.protocol.RpcCall
import chat.inline.protocol.RpcError
import chat.inline.protocol.RpcResult
import chat.inline.protocol.SyncSkippedSequence
import chat.inline.protocol.Update
import chat.inline.protocol.UpdateBucket
import chat.inline.protocol.UpdateBucketChat
import chat.inline.protocol.UpdateBucketSpace
import chat.inline.protocol.UpdateBucketUser
import chat.inline.protocol.User
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlin.math.min

/**
 * Keeps the store level with the server: https://inline.chat/docs/technical/sync.
 *
 * A change that follows the stored position is stored, one at or below it is a repeat, and one further ahead means
 * something is missing: then the whole bucket is read from the stored position. Runs on one thread.
 */
internal class Sync(
    private val ledger: Ledger,
    private val ask: suspend (RpcCall) -> RpcResult,
    private val problem: (Throwable) -> Unit,
    private val scope: CoroutineScope,
    /** Gets what was read because it was missed, once it is stored. */
    private val missed: (List<Update>) -> Unit = {},
) {
    private val at = HashMap<Bucket, Long>()
    /** The chat with each person, also when we don't have it. */
    private val direct = HashMap<Long, Long>()
    private var checked: Long? = null
    /** Chats that someone here opened. */
    private val needed = HashSet<Bucket>()
    private var unclear = emptyList<Bucket>()
    /** See [Positions.missing]. */
    private var missing: Long? = null
    private var looking: Reading? = null

    /** What was heard of chats that aren't here, since the server was asked for the next part of its list. */
    private val unknown = HashMap<Bucket, Long>()

    /** What was heard of while the whole account is being read, or before it ever was. */
    private var meanwhile: HashMap<Bucket, Long>? = null
    /** What came then and has no number, such as a reaction: nobody would say it again. And what is about a direct chat with someone we don't know yet. */
    private val loose = ArrayList<Update>()

    private class Reading {
        lateinit var job: Job

        /** The number we heard of since the server was asked. */
        var heard = 0L

        /** It went away while it was being read, and nobody has asked for it since. */
        var lost = false

        /** The account changed something about it since the server was asked: the answer can be from before that. */
        var stale = false

        fun asking() { heard = 0; stale = false }
    }

    /** Buckets being read now, or waiting for their turn. */
    private val reading = HashMap<Bucket, Reading>()

    /** How many have their turn, and how many of those are chats that nobody opened. */
    private var busy = 0
    private var unasked = 0
    /** Goes up when a turn may have become free. */
    private val turns = MutableStateFlow(0)

    /** Held from the look at whether an answer is [Reading.stale] until it is stored. */
    private val storing = Mutex()

    /** Everything that runs for the current connection. */
    private var session = CoroutineScope(Job().apply { cancel() })

    /** The connection ended before everything was read, so the next one has to look again from the same date. */
    private var gaveUp = false

    /** A new connection: finds out what changed while there was none. */
    suspend fun opened() {
        session.coroutineContext.job.cancelAndJoin(); reading.clear(); looking = null; unknown.clear(); loose.clear(); busy = 0; unasked = 0; gaveUp = false
        load()
        meanwhile = if (checked == null || Bucket.Account !in at) HashMap() else null
        session = CoroutineScope(scope.coroutineContext + Job(scope.coroutineContext.job))
        session.launch { try { stubbornly { discover() } } catch (_: ConnectionLost) {} }
    }

    private suspend fun load() {
        val positions = ledger.positions()
        checked = positions.checked; at.clear(); at += positions.buckets; direct += positions.direct; unclear = positions.unclear; missing = positions.missing
    }

    fun need(chat: Long, changed: Boolean) {
        val bucket = Bucket.Chat(chat)
        // If it is waiting for its turn, it goes first now.
        if (needed.add(bucket)) turns.update { it + 1 }
        val noted = meanwhile
        if (noted != null) { if (changed) noted[bucket] = Long.MAX_VALUE; return }
        if (changed) heard(bucket, Long.MAX_VALUE)
        if (changed || bucket !in at) catchUp(bucket)
    }

    /** Completes [came] once nothing of the bucket is being read any more. With [look] it is read first: something changed there. */
    fun settle(bucket: Bucket, look: Boolean, came: CompletableDeferred<Unit>) {
        val noted = meanwhile
        if (look && noted != null) noted[bucket] = Long.MAX_VALUE else if (look) { heard(bucket, Long.MAX_VALUE); catchUp(bucket) }
        val job = reading[bucket]?.job; if (job == null) came.complete(Unit) else scope.launch { job.join(); came.complete(Unit) }
    }

    // ---- changes the server sends by itself ----

    suspend fun pushed(updates: List<Update>) {
        meanwhile?.let { return hold(updates, it) }
        val steps = ArrayList<Step>(); val ahead = HashMap<Bucket, Long>(); val behind = HashSet<Bucket>()
        fun position(bucket: Bucket) = ahead[bucket] ?: at[bucket]
        fun missed(bucket: Bucket, seq: Long) { if (concerns(bucket)) { heard(bucket, seq); behind += bucket } else if (looking != null) unknown.merge(bucket, seq, ::maxOf) }
        for (update in updates) {
            learn(update); val hint = update.hint()
            if (hint != null) { if ((position(hint.first) ?: -1) < hint.second) missed(hint.first, hint.second); continue }
            val buckets = update.buckets { direct[it] }; val seq = update.seq?.toLong() ?: 0
            // A direct chat that was there already, opened for us now. That comes without a number, and without the dialog.
            if (seq == 0L && update.new_chat != null) for (bucket in buckets) if (bucket !in at) missed(bucket, Long.MAX_VALUE)
            when {
                // The number is what says that no message is missing before it.
                seq == 0L && update.new_message != null -> for (bucket in buckets) missed(bucket, Long.MAX_VALUE)
                seq == 0L -> steps += Step(null, 0, 0, listOf(update))
                // From one of two streams without saying which: it can't move a position.
                buckets.size != 1 -> for (bucket in buckets) missed(bucket, Long.MAX_VALUE)
                else -> {
                    val bucket = buckets.single(); val stored = position(bucket)
                    when {
                        underway(bucket) -> heard(bucket, seq)
                        stored != null && seq <= stored -> Unit
                        stored != null && seq == stored + 1 -> { steps += Step(bucket, stored, seq, listOf(update)); ahead[bucket] = seq }
                        else -> missed(bucket, seq)
                    }
                }
            }
        }
        if (steps.isNotEmpty()) behind += store(steps)
        for (bucket in behind) catchUp(bucket)
    }

    /** While the whole account is read, changes are only noted: whether it has them in it shows when it is here. */
    private fun hold(updates: List<Update>, noted: HashMap<Bucket, Long>) {
        for (update in updates) {
            learn(update); val hint = update.hint(); if (hint != null) { noted.merge(hint.first, hint.second, ::maxOf); continue }
            val buckets = update.buckets { direct[it] }; val seq = update.seq?.toLong() ?: 0; if (buckets.isEmpty()) loose += update
            // Without a number, or from one of two streams: one more than we can know of makes sure that it is looked at.
            for (bucket in buckets) noted.merge(bucket, if (buckets.size == 1 && seq > 0) seq else Long.MAX_VALUE, ::maxOf)
        }
    }

    /**
     * The server tells us about every chat we could read. Those that nobody opened are left alone: they aren't in the
     * list, and asking for one would put it there. The account's own changes say when one is opened or becomes ours.
     * A direct chat is always ours, and nothing is said when it is started on another device.
     */
    private fun concerns(bucket: Bucket) = bucket !is Bucket.Chat || bucket in at || bucket in needed || underway(bucket) || direct.containsValue(bucket.id)

    /** It is being read, or will be. The reader of one that went away only has to notice that. */
    private fun underway(bucket: Bucket) = reading[bucket]?.lost == false
    private fun heard(bucket: Bucket, seq: Long) { reading[bucket]?.let { it.heard = maxOf(it.heard, seq) } }
    private fun learn(chat: Long, user: Long?) { if (user != null && chat != 0L) direct[user] = chat }
    private fun learn(update: Update) {
        update.new_message?.message?.let { learn(it.chat_id, it.peer_id?.user?.user_id) }
        update.chat_has_new_updates?.let { learn(it.chat_id, it.peer_id?.user?.user_id) }
        update.new_chat?.chat?.let { learn(it.id, it.peer_id?.user?.user_id) }
    }

    /** Commits, and answers with what has to be caught up with now. */
    private suspend fun store(steps: List<Step>): Set<Bucket> = storing.withLock { storeNow(steps) }

    private suspend fun storeNow(steps: List<Step>): Set<Bucket> {
        val stored = ledger.store(steps)
        for (step in steps) step.bucket?.let { at.merge(it, step.seq, ::maxOf) }
        for ((bucket, seq) in stored.elsewhere) if (seq != null) at[bucket] = seq else at -= bucket
        at -= stored.unclear
        // With a chat come and go the threads in it, also those that we haven't heard of.
        val comings = stored.gone.isNotEmpty() || stored.missing != null
        // Whoever takes us out of a thread in a chat of others, or adds us again, changes what we may do there, and nothing else is said.
        val allowed = steps.flatMap { it.updates }.mapNotNull { it.chat_permissions }.map { Bucket.Chat(it.chat_id) }
        // The store can't tell which chat with a person is meant until that chat is here.
        val touched = stored.touched + steps.flatMap { it.updates }.mapNotNull { update -> direct[update.person()]?.let(Bucket::Chat) } + allowed
        for ((bucket, now) in reading) if (comings || bucket in touched) now.stale = true
        if (steps.any { it.bucket == Bucket.Account }) looking?.stale = true
        follow(stored)
        for (bucket in allowed) heard(bucket, Long.MAX_VALUE)
        return stored.elsewhere.keys - stored.gone + stored.unclear + allowed.filter { it in at }
    }

    private fun follow(stored: Stored) {
        at -= stored.gone; for (bucket in stored.gone) reading[bucket]?.lost = true
        // The part of the list that is on its way can still name those that went, and can begin after those that came.
        if (stored.gone.isNotEmpty() || stored.missing != null) looking?.stale = true
        stored.missing?.let { from -> missing = minOf(missing ?: from, from); lookAtTheOpen(); look() }
    }

    // ---- reading what is missing ----

    private suspend fun discover() {
        val since = checked
        if (since == null || Bucket.Account !in at) return replaceAccount()
        // Hints for chats and spaces come before the answer and have been handled when it is here.
        val state = ask(RpcCall(Method.GET_UPDATES_STATE, getUpdatesState = GetUpdatesStateInput(date = since))).getUpdatesState!!
        if (state.date < since) return replaceAccount()
        if ((state.seq ?: 0) > (at[Bucket.Account] ?: -1)) catchUp(Bucket.Account)
        lookAtTheRest()
        // The new date counts only once everything it led to is stored.
        while (reading.isNotEmpty()) reading.values.first().job.join()
        if (!gaveUp) { ledger.checked(state.date); checked = state.date }
    }

    private fun catchUp(bucket: Bucket) {
        reading[bucket]?.let { it.lost = false; return }
        val now = Reading(); reading[bucket] = now
        now.job = session.launch(start = CoroutineStart.LAZY) {
            try { stubbornly { inTurn(bucket) { read(bucket, now) } } } catch (_: ConnectionLost) { gaveUp = true } finally { reading -= bucket }
        }
        // A connection that just ended takes its readers along. The next one starts them again.
        if (!now.job.start()) reading -= bucket
    }

    /** A few at a time. Chats that nobody has on screen leave a place free for what can't wait. */
    private suspend fun inTurn(bucket: Bucket, work: suspend () -> Unit) {
        fun canWait() = bucket is Bucket.Chat && bucket !in needed
        turns.first { busy < AT_ONCE && !(canWait() && unasked == AT_ONCE - 1) }
        val waited = canWait(); busy++; if (waited) unasked++
        try { work() } finally { busy--; if (waited) unasked--; turns.update { it + 1 } }
    }

    private suspend fun read(bucket: Bucket, reading: Reading) {
        while (!reading.lost) {
            val from = at[bucket]
            val through = (if (from != null) page(bucket, from, reading) else null) ?: replace(bucket, reading)
            // Without a position now, it went away or has to be read whole.
            val now = at[bucket] ?: continue
            // Something may have come while the answer was on its way.
            if (through && reading.heard <= now) return
        }
    }

    /** Stores the next changes. True when there are no more of them, null when they can't be had one by one. */
    private suspend fun page(bucket: Bucket, from: Long, reading: Reading): Boolean? {
        reading.asking()
        val page = reach(bucket, reading) { ask(RpcCall(Method.GET_UPDATES, getUpdates = GetUpdatesInput(bucket = bucket.wire(), start_seq = from))).getUpdates!! } ?: return false
        if (page.result_type == GetUpdatesResult.ResultType.RESULT_TYPE_TOO_LONG || !page.complete(from)) return null
        if (page.seq <= from) return true
        val behind = storing.withLock {
            // What the account has set for the chat comes beside the chat's own changes, which are right in any case. So does what it has set for the chat this one is in, but that is read with that chat.
            val beside = if (bucket == Bucket.Account) page.sidecars else page.sidecars?.let { it.copy(dialogs = it.dialogs.filter { dialog -> !reading.stale && bucket == Bucket.Chat(dialog.chat_id ?: 0) }) }
            storeNow(listOf(Step(bucket, from, page.seq, page.updates, beside, whole = true)))
        }
        for (other in behind) if (other != bucket) catchUp(other)
        page.updates.forEach(::learn); missed(page.updates)
        return page.final_ != false && bucket !in behind
    }

    /** Every number up to the page's end is in it, or named as left out for a reason that doesn't concern us. */
    private fun GetUpdatesResult.complete(from: Long): Boolean {
        val there = HashSet<Long>()
        updates.forEach { update -> update.seq?.let { there += it.toLong() } }
        for (skipped in skipped_sequences) if (skipped.reason == SyncSkippedSequence.Reason.IRRELEVANT_TO_BUCKET) there += skipped.seq
        return (from + 1..seq).all { it in there }
    }

    /** Stores the bucket's content as it is now. False when the answer didn't count any more. */
    private suspend fun replace(bucket: Bucket, reading: Reading): Boolean {
        reading.asking()
        when (bucket) {
            Bucket.Account -> replaceAccount()
            is Bucket.Space -> {
                val space = reach(bucket, reading) { ask(RpcCall(Method.GET_SPACE, getSpace = GetSpaceInput(bucket.id))).getSpace!!.space!! } ?: return false
                storing.withLock { if (reading.stale) return false; ledger.replaceSpace(space); at[bucket] = (space.seq ?: 0).toLong() }
            }
            is Bucket.Chat -> {
                // For the list the newest message is enough. Whoever has the chat open, or had it before, gets more.
                val more = bucket in at || bucket in needed
                val (result, newest) = reach(bucket, reading) {
                    val answer = ask(RpcCall(Method.GET_CHAT, getChat = GetChatInput(bucket.peer(), include_recent_messages = more))).getChat!!
                    // It isn't among the newest ones either after a long call, since the list leaves out what was said there.
                    val newest = answer.chat!!.last_msg_id?.takeIf { id -> answer.messages.none { it.id == id } }
                    answer to newest?.let { ask(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(bucket.peer(), listOf(it)))).getMessages!!.messages.firstOrNull() }
                } ?: return false
                val chat = result.chat!!; val seq = (chat.seq ?: 0).toLong()
                storing.withLock {
                    if (reading.stale || !more && bucket in needed) return false
                    if ((at[bucket] ?: -1) <= seq) { ledger.replaceChat(result, newest, justOne = !more); learn(chat.id, chat.peer_id?.user?.user_id); at[bucket] = seq }
                }
            }
        }
        return true
    }

    /**
     * Gets the chats that the server's list names and we don't have: those that became ours, and the threads in them,
     * which no change names. Threads are made after the chat they are in, so it is enough to look from there on.
     */
    private fun look() {
        if (missing == null || looking != null) return
        val now = Reading(); looking = now
        session.launch { try { stubbornly { while (missing != null) look(now) } } catch (_: ConnectionLost) {} finally { if (looking === now) looking = null } }
    }

    private suspend fun look(now: Reading) {
        // More of them, and lower ones, can be among the changes that are still being read.
        reading[Bucket.Account]?.job?.join()
        val from = missing ?: return; now.asking(); unknown.clear()
        val page = chats(after = ChatListOffset(from - 1).takeIf { from > 1 })
        storing.withLock {
            if (now.stale) return
            val new = page.chats.filter { Bucket.Chat(it.id) !in at }; val next = page.next_offset?.let { it.chat_id + 1 }
            ledger.add(page.copy(chats = new), next); missing = next
            for (chat in new) { at[Bucket.Chat(chat.id)] = (chat.seq ?: 0).toLong(); learn(chat.id, chat.peer_id?.user?.user_id) }
            for ((bucket, seq) in unknown) at[bucket]?.let { if (it < seq) catchUp(bucket) }
        }
    }

    private suspend fun chats(after: ChatListOffset?) = ask(RpcCall(Method.GET_CHATS, getChats = GetChatsInput(limit = CHATS, offset = after, order = ChatListOrder.CHAT_LIST_ORDER_ID))).getChats!!

    /**
     * Null when the server says there is no such thing for us, and then nobody asks for it again. That isn't the same as
     * gone: what is stored stays until the account's own changes say that it was deleted, or that we were removed.
     */
    private suspend fun <T : Any> reach(bucket: Bucket, reading: Reading, ask: suspend () -> T): T? = try { ask() } catch (refusal: Refusal) {
        if (refusal.code != RpcError.Code.CHAT_ID_INVALID && refusal.code != RpcError.Code.PEER_ID_INVALID && refusal.code != RpcError.Code.SPACE_ID_INVALID) throw refusal
        storing.withLock { if (!reading.stale) { needed -= bucket; follow(ledger.forget(bucket)) } }
        null
    }

    /** The account as far as it was read before the connection was lost. With many chats and a weak network, one connection may never live long enough for all of it. */
    private class Begun(val state: GetUpdatesStateResult, val me: User) { val pages = ArrayList<GetChatsResult>() }
    private var begun: Begun? = null

    private suspend fun replaceAccount() {
        val noted = meanwhile ?: HashMap<Bucket, Long>().also { meanwhile = it }
        // The positions come first: a change made while the lists are read is then read again instead of missed.
        // Only for the first time. Later there is something to show, and changes are stored in between.
        val before = begun.takeIf { checked == null }; val now = before ?: Begun(ask(RpcCall(Method.GET_UPDATES_STATE, getUpdatesState = GetUpdatesStateInput())).getUpdatesState!!, ask(RpcCall(Method.GET_ME, getMe = GetMeInput())).getMe!!.user!!)
        begun = now.takeIf { checked == null }; val state = now.state; val pages = now.pages
        if (pages.isEmpty() || pages.last().next_offset != null)
        do { pages += stubbornly { chats(after = pages.lastOrNull()?.next_offset) } } while (pages.last().next_offset != null)
        storing.withLock {
            ledger.replaceAccount(now.me, pages, (state.seq ?: 0).toLong(), state.date); begun = null; load()
            for (now in reading.values + listOfNotNull(looking)) now.stale = true
        }
        meanwhile = null
        // The direct chats are known now. What has a number can be in what was just read, and something newer as well.
        val (numbered, free) = loose.partition { (it.seq ?: 0) > 0 }; loose.clear(); hold(numbered, noted); loose.clear()
        if (free.isNotEmpty()) for (bucket in store(free.map { Step(null, 0, 0, listOf(it)) })) catchUp(bucket)
        for ((bucket, seq) in noted) if (concerns(bucket) && (at[bucket] ?: -1) < seq) { heard(bucket, seq); catchUp(bucket) }
        // What changed between two connections nobody told us, neither then nor now.
        if (before != null) discover() else lookAtTheRest()
    }

    private fun lookAtTheRest() { for (bucket in unclear) if (bucket !in at) catchUp(bucket); lookAtTheOpen(); look() }
    private fun lookAtTheOpen() { for (bucket in needed) if (bucket !in at) catchUp(bucket) }

    /** Tries again after trouble for as long as the connection lasts: no other one is coming meanwhile. */
    private suspend fun <T> stubbornly(work: suspend () -> T): T {
        var failures = 0
        while (true) {
            try { return work() } catch (lost: ConnectionLost) { throw lost } catch (cancelled: CancellationException) { throw cancelled } catch (trouble: Exception) {
                problem(trouble)
                delay(maxOf(((trouble as? Refusal)?.retryAfterSeconds ?: 0) * 1000L, min(60_000L, 1000L shl min(failures++, 6))))
            }
        }
    }
}

/** In one answer. More would keep a slow network busy for longer than we wait for a sign of life. */
private const val CHATS = 40
/** Things read at the same time. */
private const val AT_ONCE = 4

internal fun Bucket.Chat.peer() = InputPeer(chat = InputPeerChat(id))

private fun Bucket.wire() = when (this) {
    Bucket.Account -> UpdateBucket(user = UpdateBucketUser())
    is Bucket.Space -> UpdateBucket(space = UpdateBucketSpace(id))
    is Bucket.Chat -> UpdateBucket(chat = UpdateBucketChat(peer()))
}

/** "This bucket is at that number": says that there is something, not what. */
private fun Update.hint(): Pair<Bucket, Long>? {
    // Without a number it can be any.
    fun Bucket.at(seq: Int) = this to if (seq == 0) Long.MAX_VALUE else seq.toLong()
    chat_has_new_updates?.let { return Bucket.Chat(it.chat_id).at(it.update_seq) }
    space_has_new_updates?.let { return Bucket.Space(it.space_id).at(it.update_seq) }
    user_has_new_updates?.let { return Bucket.Account.at(it.update_seq) }
    return null
}

/** With whom the direct chat is that the account changed something about. */
private fun Update.person(): Long? = (dialog_archived?.peer_id ?: update_read_max_id?.peer_id ?: mark_as_unread?.peer_id ?: unread_activity?.peer_id ?: dialog_notification_settings?.peer_id ?: dialog_follow_mode?.peer_id)?.user?.user_id

/** The stream an update is numbered in. Two when the update can be from either, none when we can't tell. */
internal fun Update.buckets(chatOf: (user: Long) -> Long?): List<Bucket> {
    fun chat(id: Long?) = listOfNotNull(id?.takeIf { it != 0L }?.let(Bucket::Chat))
    fun peer(peer: chat.inline.protocol.Peer?) = chat(peer?.chat?.chat_id ?: peer?.user?.user_id?.let(chatOf))
    fun either(bucket: Bucket) = listOf(Bucket.Account, bucket)
    new_message?.let { return chat(it.message?.chat_id) }
    edit_message?.let { return chat(it.message?.chat_id) }
    delete_messages?.let { return peer(it.peer_id) }
    message_attachment?.let { return if (it.chat_id != 0L) chat(it.chat_id) else peer(it.peer_id) }
    acknowledgement?.let { return if (it.chat_id != 0L) chat(it.chat_id) else peer(it.peer_id) }
    delete_chat?.let { return peer(it.peer_id) }
    new_chat?.let { return chat(it.chat?.id) }
    chat_moved?.let { return chat(it.chat?.id) }
    chat_visibility?.let { return chat(it.chat_id) }
    chat_info?.let { return chat(it.chat_id) }
    chat_skip_pts?.let { return chat(it.chat_id) }
    pinned_messages?.let { return peer(it.peer_id) }
    agent_session_state?.let { return peer(it.bucket_peer_id ?: it.agent_session?.peer_id) }
    agent_participation?.let { return peer(it.participation?.peer_id) }
    clear_chat_history?.let { clear -> return clear.space_id?.let { listOf(Bucket.Space(it)) } ?: peer(clear.peer_id) }
    participant_add?.let { return either(Bucket.Chat(it.chat_id)) }
    participant_delete?.let { return either(Bucket.Chat(it.chat_id)) }
    participant_group_add?.let { return either(Bucket.Chat(it.chat_id)) }
    participant_group_delete?.let { return either(Bucket.Chat(it.chat_id)) }
    space_member_delete?.let { return either(Bucket.Space(it.space_id)) }
    space_member_add?.member?.let { return listOf(Bucket.Space(it.space_id)) }
    space_member_update?.member?.let { return listOf(Bucket.Space(it.space_id)) }
    space_settings?.let { return listOf(Bucket.Space(it.space_id)) }
    space_profile?.let { return listOf(Bucket.Space(it.space_id)) }
    val account = join_space ?: updated_user ?: update_user_settings ?: dialog_archived ?: dialog_notification_settings ?: update_read_max_id
        ?: chat_open ?: dialog_follow_mode ?: dialog_collapsed_max_id ?: dialog_translation ?: message_action_answered ?: user_added_to_chat
        ?: user_removed_from_chat ?: dialog_folder ?: unread_activity ?: mark_as_unread ?: chat_permissions
        ?: message_action_invoked ?: agent_grant ?: agent_runtime ?: agent_settings ?: agent_session_control
    return if (account != null) listOf(Bucket.Account) else emptyList()
}
