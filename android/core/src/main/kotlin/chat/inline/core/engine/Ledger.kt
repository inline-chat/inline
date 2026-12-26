package chat.inline.core.engine

import chat.inline.protocol.GetChatResult
import chat.inline.protocol.GetChatsResult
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
    /** They became ours, or may have. */
    val coming: Set<Bucket>,
)

/** Where the account stands. */
class Positions(
    /** Up to when the server was asked what changed. Null: the whole account has to be read. */
    val checked: Long?,
    /** Up to which number each bucket is stored. */
    val buckets: Map<Bucket, Long>,
    /** The chat of each person written to directly. */
    val direct: Map<Long, Long>,
    /** Chats in our list without a position: they have to be read whole. */
    val unclear: List<Bucket.Chat>,
    /** Chats that became ours, or may have, and weren't read yet. */
    val coming: List<Bucket.Chat>,
)

/** What an [Engine] needs from the store. Every call is one transaction, and has been committed when it returns. */
interface Ledger {
    suspend fun positions(): Positions

    /** Stores the steps in order. */
    suspend fun store(steps: List<Step>): Stored

    /**
     * The account as it is now. Of the kind of chats the list names, the others are gone. [heardOf] are chats that were
     * named while the list was read: the ones that aren't in it are remembered as [Positions.coming].
     */
    suspend fun replaceAccount(me: User, pages: List<GetChatsResult>, seq: Long, checked: Long, heardOf: Collection<Long> = emptyList())

    /** One chat as it is now, with its newest messages. [threads] are the ones in it that are ours: those that aren't stored are remembered as [Positions.coming]. */
    suspend fun replaceChat(chat: GetChatResult, threads: Collection<Long> = emptyList())
    suspend fun replaceSpace(space: Space)

    /** We can't read this bucket any more. What is stored of a chat or space stays, but is no longer kept level: the account's own changes say when it is gone. */
    suspend fun forget(bucket: Bucket)
    suspend fun checked(date: Long)
}
