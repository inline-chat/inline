package chat.inline.core.engine

import chat.inline.protocol.GetChatResult
import chat.inline.protocol.GetChatsResult
import chat.inline.protocol.Message
import chat.inline.protocol.Space
import chat.inline.protocol.Update
import chat.inline.protocol.UpdateSidecars
import chat.inline.protocol.User

/** One numbered stream of changes on the server. */
sealed interface Bucket {
    data object Account : Bucket
    data class Space(val id: Long) : Bucket
    data class Chat(val id: Long) : Bucket
}

/** [updates] bring [bucket] from [from] to [seq]. Without a bucket they have no place in a stream, such as a reaction. */
class Step(
    val bucket: Bucket?,
    val from: Long,
    val seq: Long,
    val updates: List<Update>,
    /** What they are about, as it is now. */
    val beside: UpdateSidecars? = null,
    /** They were asked for. Those the server pushes leave some things out. */
    val whole: Boolean = false,
)

/** What became of some steps. */
class Stored(
    /** Gone with them, such as a chat we were removed from. */
    val gone: Set<Bucket>,
    /** These stand somewhere else than their step started from, or nowhere (null). Nothing of such a step was stored. */
    val elsewhere: Map<Bucket, Long?>,
    /** Not known well enough any more to be kept level. They have to be read whole. */
    val unclear: Set<Bucket>,
    /** Chats for which they set something that is the account's own, such as that it is open. */
    val touched: Set<Bucket>,
    /** The lowest of the chats that became ours with them, or may have. See [Positions.missing]. */
    val missing: Long?,
)

/** Where the account stands. */
class Positions(
    /** Up to when the server was asked what changed. Null: the whole account has to be read. */
    val checked: Long?,
    /** Up to which number each bucket is stored. */
    val buckets: Map<Bucket, Long>,
    /** The chat of each person written to directly. */
    val direct: Map<Long, Long>,
    /** Chats that the server's list names, without a position: they have to be read whole. */
    val unclear: List<Bucket.Chat>,
    /** From this chat on, the server's list may name some that aren't here. Null: all of them are. */
    val missing: Long?,
)

/** What an [Engine] needs from the store. Every call is one transaction, and has been committed when it returns. */
interface Ledger {
    suspend fun positions(): Positions

    /** Stores the steps in order. */
    suspend fun store(steps: List<Step>): Stored

    /** The account as it is now. Of the kind of chats the list names, the others are gone. */
    suspend fun replaceAccount(me: User, pages: List<GetChatsResult>, seq: Long, checked: Long)

    /** Chats from the server's list that aren't here. The rest of the list, from [missing] on, wasn't looked at yet. */
    suspend fun add(page: GetChatsResult, missing: Long?)

    /** One chat as it is now, with its newest messages. [newest]: the one that the list shows, if it isn't among those. [justOne]: the others weren't asked for. */
    suspend fun replaceChat(chat: GetChatResult, newest: Message?, justOne: Boolean)
    suspend fun replaceSpace(space: Space)

    /** We can't read this bucket any more. What is stored of a chat or space stays, but is no longer kept level: the account's own changes say when it is gone. */
    suspend fun forget(bucket: Bucket): Stored
    suspend fun checked(date: Long)
}
