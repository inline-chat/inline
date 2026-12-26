package chat.inline.core.engine

import chat.inline.protocol.ChatListOrder
import chat.inline.protocol.GetChatInput
import chat.inline.protocol.GetChatsInput
import chat.inline.protocol.GetChatsResult
import chat.inline.protocol.GetMeInput
import chat.inline.protocol.GetMessagesInput
import chat.inline.protocol.GetSpaceInput
import chat.inline.protocol.GetThreadSubthreadsInput
import chat.inline.protocol.GetUpdatesInput
import chat.inline.protocol.GetUpdatesResult
import chat.inline.protocol.GetUpdatesStateInput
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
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
) {
    private val at = HashMap<Bucket, Long>()
    private val direct = HashMap<Long, Long>()
    private var checked: Long? = null
    /** Chats that someone here opened. */
    private val needed = HashSet<Bucket>()
    private var unclear = emptyList<Bucket>()

    /** What was heard of while the whole account is being read, or before it ever was. */
    private var meanwhile: HashMap<Bucket, Long>? = null

    private class Reading {
        lateinit var job: Job

        /** The number we heard of. */
        var heard = 0L

        /** It went away while it was being read, and nobody has asked for it since. */
        var lost = false

        /** Something went away since the server was asked: its answer can be from before that. */
        var stale = false
    }

    /** Buckets being read now. */
    private val reading = HashMap<Bucket, Reading>()
    private val slots = Semaphore(4)

    /** What became ours, or may have, until it was read. Joining a space can bring hundreds. */
    private val coming = LinkedHashSet<Bucket>()
    private var fetching = 0

    /** Held from the look at whether an answer still counts until it is stored. */
    private val storing = Mutex()

    /** Everything that runs for the current connection. */
    private var session = CoroutineScope(Job().apply { cancel() })

    /** The connection ended before everything was read, so the next one has to look again from the same date. */
    private var gaveUp = false

    /** A new connection: finds out what changed while there was none. */
    suspend fun opened() {
        session.coroutineContext.job.cancelAndJoin(); reading.clear(); coming.clear(); fetching = 0; gaveUp = false
        load()
        meanwhile = if (checked == null) HashMap() else null
        session = CoroutineScope(scope.coroutineContext + Job(scope.coroutineContext.job))
        session.launch { try { stubbornly { discover() } } catch (_: ConnectionLost) {} }
    }

    private suspend fun load() {
        val positions = ledger.positions()
        checked = positions.checked; at.clear(); at += positions.buckets; direct.clear(); direct += positions.direct; unclear = positions.unclear; coming += positions.coming
    }

    fun need(chat: Long, changed: Boolean) {
        val bucket = Bucket.Chat(chat); needed += bucket
        val noted = meanwhile
        if (noted != null) { if (changed) noted[bucket] = Long.MAX_VALUE; return }
        if (changed) heard(bucket, Long.MAX_VALUE)
        if (changed || bucket !in at) catchUp(bucket)
    }

    // ---- changes the server sends by itself ----

    suspend fun pushed(updates: List<Update>) {
        meanwhile?.let { return hold(updates, it) }
        val steps = ArrayList<Step>(); val ahead = HashMap<Bucket, Long>(); val behind = HashSet<Bucket>()
        fun position(bucket: Bucket) = ahead[bucket] ?: at[bucket]
        for (update in updates) {
            update.new_message?.message?.let { learn(it.chat_id, it.peer_id?.user?.user_id) }
            val hint = update.hint()
            if (hint != null) { if (hint.second == 0L || (position(hint.first) ?: -1) < hint.second) { heard(hint.first, hint.second); behind += hint.first }; continue }
            val buckets = update.buckets { direct[it] }; val seq = update.seq?.toLong() ?: 0
            when {
                // The number is what says that no message is missing before it.
                seq == 0L && update.new_message != null -> for (bucket in buckets) { heard(bucket, Long.MAX_VALUE); behind += bucket }
                seq == 0L -> steps += Step(null, 0, 0, listOf(update))
                // From one of two streams without saying which: it can't move a position.
                buckets.size != 1 -> for (bucket in buckets) { heard(bucket, 0); behind += bucket }
                else -> {
                    val bucket = buckets.single(); val stored = position(bucket)
                    when {
                        bucket in reading -> heard(bucket, seq)
                        stored != null && seq <= stored -> Unit
                        stored != null && seq == stored + 1 -> { steps += Step(bucket, stored, seq, listOf(update)); ahead[bucket] = seq }
                        else -> { heard(bucket, seq); behind += bucket }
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
            val hint = update.hint()
            if (hint != null) noted.merge(hint.first, hint.second, ::maxOf)
            // From one of two streams: one more than we can know of makes sure that both are looked at.
            else update.buckets { direct[it] }.let { of -> for (bucket in of) noted.merge(bucket, if (of.size == 1) (update.seq ?: 0).toLong() else Long.MAX_VALUE, ::maxOf) }
        }
    }

    /** Reads what became ours, a few at a time: there is always a slot left for what can't wait. */
    private fun fetch() {
        repeat(minOf(FETCHING - fetching, coming.size)) {
            fetching++
            session.launch {
                while (true) { val next = coming.firstOrNull { it !in reading } ?: break; catchUp(next); reading[next]?.job?.join() }
                fetching--
            }
        }
    }

    private fun heard(bucket: Bucket, seq: Long) { reading[bucket]?.let { it.heard = maxOf(it.heard, seq) } }
    private fun learn(chat: Long, user: Long?) { if (user != null && chat != 0L) direct[user] = chat }

    /** Commits, and answers with what has to be caught up with now. */
    private suspend fun store(steps: List<Step>): Set<Bucket> = storing.withLock {
        val stored = ledger.store(steps)
        for (step in steps) step.bucket?.let { at[it] = step.seq }
        for ((bucket, seq) in stored.elsewhere) if (seq != null) at[bucket] = seq else at -= bucket
        at -= stored.gone; at -= stored.unclear
        for (bucket in stored.gone) reading[bucket]?.lost = true
        if (stored.gone.isNotEmpty()) reading.values.forEach { it.stale = true }
        coming -= stored.gone; coming += stored.coming; for (bucket in stored.coming) reading[bucket]?.lost = false
        fetch()
        stored.elsewhere.keys - stored.gone + stored.unclear
    }

    // ---- reading what is missing ----

    private suspend fun discover() {
        val since = checked
        if (since == null || Bucket.Account !in at) return replaceAccount()
        // Hints for chats and spaces come before the answer and have been handled when it is here.
        val state = ask(RpcCall(Method.GET_UPDATES_STATE, getUpdatesState = GetUpdatesStateInput(date = since))).getUpdatesState!!
        if (state.date < since) return replaceAccount()
        if ((state.seq ?: 0) > at.getValue(Bucket.Account)) catchUp(Bucket.Account)
        lookAtTheRest()
        // The new date counts only once everything it led to is stored.
        while (reading.isNotEmpty()) reading.values.first().job.join()
        if (!gaveUp) { ledger.checked(state.date); checked = state.date }
    }

    private fun catchUp(bucket: Bucket) {
        reading[bucket]?.let { it.lost = false; return }
        val now = Reading(); reading[bucket] = now
        now.job = session.launch(start = CoroutineStart.LAZY) {
            try { stubbornly { slots.withPermit { read(bucket, now) } } } catch (_: ConnectionLost) { gaveUp = true } finally { reading -= bucket; coming -= bucket }
        }
        // A connection that just ended takes its readers along. The next one starts them again.
        if (!now.job.start()) reading -= bucket
    }

    private suspend fun read(bucket: Bucket, reading: Reading) {
        while (!reading.lost) {
            val from = at[bucket]
            val through = (if (from != null) page(bucket, from) else null) ?: replace(bucket, reading)
            // Without a position now, it went away or has to be read whole.
            val now = at[bucket] ?: continue
            // Something may have come while the answer was on its way. An answer that brings nothing ends it in any case.
            if (through && (reading.heard <= now || now == from)) return
        }
    }

    /** Stores the next changes. True when there are no more of them, null when they can't be had one by one. */
    private suspend fun page(bucket: Bucket, from: Long): Boolean? {
        val page = reach(bucket) { ask(RpcCall(Method.GET_UPDATES, getUpdates = GetUpdatesInput(bucket = bucket.wire(), start_seq = from))).getUpdates!! } ?: return true
        if (page.result_type == GetUpdatesResult.ResultType.RESULT_TYPE_TOO_LONG || !page.complete(from)) return null
        if (page.seq <= from) return true
        val behind = store(listOf(Step(bucket, from, page.seq, page.updates, page.sidecars, whole = true)))
        for (other in behind) if (other != bucket) catchUp(other)
        for (update in page.updates) update.new_message?.message?.let { learn(it.chat_id, it.peer_id?.user?.user_id) }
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
        reading.stale = false
        when (bucket) {
            Bucket.Account -> replaceAccount()
            is Bucket.Space -> {
                val space = reach(bucket) { ask(RpcCall(Method.GET_SPACE, getSpace = GetSpaceInput(bucket.id))).getSpace!!.space!! } ?: return true
                storing.withLock { if (reading.stale) return false; ledger.replaceSpace(space); at[bucket] = (space.seq ?: 0).toLong() }
            }
            is Bucket.Chat -> {
                // For the list the newest message is enough. Whoever has the chat open, or had it before, gets more.
                val more = bucket in at || bucket in needed; val new = bucket in coming
                val (result, threads) = reach(bucket) {
                    val answer = ask(RpcCall(Method.GET_CHAT, getChat = GetChatInput(bucket.peer(), include_recent_messages = more))).getChat!!; val newest = answer.chat!!.last_msg_id
                    val messages = if (more || newest == null) answer.messages else ask(RpcCall(Method.GET_MESSAGES, getMessages = GetMessagesInput(bucket.peer(), listOf(newest)))).getMessages!!.messages
                    answer.copy(messages = messages) to if (new) threads(bucket.id) else emptyList()
                } ?: return true
                val chat = result.chat!!; val seq = (chat.seq ?: 0).toLong()
                storing.withLock {
                    // Something went away, or someone opened the chat, or it became ours, while the answers were on their way.
                    if (reading.stale || !more && bucket in needed || !new && bucket in coming) return false
                    if ((at[bucket] ?: -1) <= seq) { ledger.replaceChat(result, threads); learn(chat.id, chat.peer_id?.user?.user_id); at[bucket] = seq }
                }
                threads.map(Bucket::Chat).filterTo(coming) { it !in at }; fetch()
            }
        }
        return true
    }

    /** The threads in a chat that are in our list. The server doesn't name them when the chat becomes ours. */
    private suspend fun threads(chat: Long): List<Long> {
        val found = ArrayList<Long>(); var offset: Long? = null
        while (true) {
            val page = ask(RpcCall(Method.GET_THREAD_SUBTHREADS, getThreadSubthreads = GetThreadSubthreadsInput(chat, offset, CHATS))).getThreadSubthreads!!
            offset = page.items.lastOrNull()?.id ?: return found
            page.dialogs.filter { it.chat_list_hidden != true }.mapNotNullTo(found) { it.chat_id }
        }
    }

    /**
     * Null when the server says there is no such thing for us. That isn't the same as gone: what is stored stays until
     * the account's own changes say that it was deleted, or that we were removed.
     */
    private suspend fun <T : Any> reach(bucket: Bucket, ask: suspend () -> T): T? = try { ask() } catch (refusal: Refusal) {
        if (refusal.code != RpcError.Code.CHAT_ID_INVALID && refusal.code != RpcError.Code.PEER_ID_INVALID && refusal.code != RpcError.Code.SPACE_ID_INVALID) throw refusal
        reading[bucket]?.lost = true; ledger.forget(bucket); at -= bucket; needed -= bucket
        null
    }

    private suspend fun replaceAccount() {
        val noted = meanwhile ?: HashMap<Bucket, Long>().also { meanwhile = it }; val before = at.keys.toSet()
        // The positions come first: a change made while the lists are read is then read again instead of missed.
        val state = ask(RpcCall(Method.GET_UPDATES_STATE, getUpdatesState = GetUpdatesStateInput())).getUpdatesState!!
        val me = ask(RpcCall(Method.GET_ME, getMe = GetMeInput())).getMe!!.user!!
        val pages = ArrayList<GetChatsResult>()
        do {
            val input = GetChatsInput(limit = CHATS, offset = pages.lastOrNull()?.next_offset, order = ChatListOrder.CHAT_LIST_ORDER_ID)
            pages += stubbornly { ask(RpcCall(Method.GET_CHATS, getChats = input)) }.getChats!!
        } while (pages.last().next_offset != null)
        // The list can be from before a chat became ours, though it was named or even read meanwhile.
        storing.withLock {
            val heardOf = (noted.keys + at.keys - before).filterIsInstance<Bucket.Chat>()
            ledger.replaceAccount(me, pages, (state.seq ?: 0).toLong(), state.date, heardOf.map { it.id })
            load()
        }
        meanwhile = null
        for ((bucket, seq) in noted) if ((at[bucket] ?: -1) < seq) catchUp(bucket)
        lookAtTheRest()
    }

    private fun lookAtTheRest() { for (bucket in needed + unclear) if (bucket !in at) catchUp(bucket); fetch() }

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
private const val FETCHING = 3

internal fun Bucket.Chat.peer() = InputPeer(chat = InputPeerChat(id))

private fun Bucket.wire() = when (this) {
    Bucket.Account -> UpdateBucket(user = UpdateBucketUser())
    is Bucket.Space -> UpdateBucket(space = UpdateBucketSpace(id))
    is Bucket.Chat -> UpdateBucket(chat = UpdateBucketChat(peer()))
}

/** "This bucket is at that number": says that there is something, not what. */
private fun Update.hint(): Pair<Bucket, Long>? {
    chat_has_new_updates?.let { return Bucket.Chat(it.chat_id) to it.update_seq.toLong() }
    space_has_new_updates?.let { return Bucket.Space(it.space_id) to it.update_seq.toLong() }
    user_has_new_updates?.let { return Bucket.Account to it.update_seq.toLong() }
    return null
}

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
