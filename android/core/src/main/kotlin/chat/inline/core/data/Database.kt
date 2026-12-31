package chat.inline.core.data

import androidx.room3.Dao
import androidx.room3.Database
import androidx.room3.Entity
import androidx.room3.Index
import androidx.room3.Insert
import androidx.room3.OnConflictStrategy
import androidx.room3.PrimaryKey
import androidx.room3.Query
import androidx.room3.RoomDatabase
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import kotlin.coroutines.CoroutineContext

// Each table keeps the server's own object as the bytes it came in (`content`), beside the few columns we look things up by.

/** One row: whose data this is. */
@Entity("account")
class AccountRow(
    val user: Long,
    /** Up to when the server was asked what changed. */
    val checked: Long,
    /** The [UNDERSTANDS] of the app that stored this. */
    val understands: Int,
    /** From this chat on, the server's list may name some that aren't here yet. Null: all of them are. */
    val missing: Long? = null,
    @PrimaryKey val id: Int = 0,
)

/** How far a stream of changes is stored. Kind 0 is the account, 1 a space, 2 a chat. */
@Entity("position", primaryKeys = ["kind", "id"])
class PositionRow(val kind: Int, val id: Long, val seq: Long)

@Entity("user")
class UserRow(@PrimaryKey val id: Long, val content: ByteArray)

@Entity("space")
class SpaceRow(@PrimaryKey val id: Long, val content: ByteArray)

@Entity("chat", indices = [Index("person"), Index("parent")])
class ChatRow(
    @PrimaryKey val id: Long,
    /** The other person, in a direct chat. */
    val person: Long?,
    val parent: Long?,
    val space: Long?,
    /** When it was made. */
    val date: Long,
    /** The newest message, as the chat list shows it. */
    val newest: Long?,
    /** Every message from this one on is stored. 0: from the beginning. Null: we can't tell, because all that is known is the one the list shows. */
    val heldFrom: Long?,
    val content: ByteArray,
)

/** What the account has set for a chat, and how far it has read. */
@Entity("dialog")
class DialogRow(
    @PrimaryKey val chat: Long,
    /** The server's list names it: it isn't hidden. */
    val listed: Boolean,
    /** In the app's main list: the person keeps it open, and it is neither archived nor hidden. */
    val inbox: Boolean,
    val pinned: Boolean,
    /** Its number of unread messages has every change of the chat up to this one in it. */
    val asOf: Long,
    val content: ByteArray,
)

@Entity("message", primaryKeys = ["chat", "id"])
class MessageRow(
    val chat: Long,
    val id: Long,
    val date: Long,
    /** The number this phone sent it under, so that its row on screen stays the same one. */
    val random: Long?,
    /** It is one of the unread messages until it is read. */
    val counts: Boolean,
    val content: ByteArray,
)

/** A message on its way. It becomes a [MessageRow] in the transaction that stores the server's version. */
@Entity("outgoing", indices = [Index("chat")])
class OutgoingRow(
    @PrimaryKey val random: Long,
    /** The order they were written in. */
    val place: Long,
    val chat: Long,
    val date: Long,
    /** The ID the server gave it, once known. */
    val message: Long?,
    val failed: Boolean,
    /** The `SendMessageInput`. */
    val content: ByteArray,
)

class ListedRow(val id: Long, val listed: Boolean, val chat: ByteArray, val dialog: ByteArray, val newest: ByteArray?, val person: ByteArray?)
class DirectRow(val person: Long, val id: Long)

/**
 * Raise this when an update that older versions of the app passed over is applied from now on. Phones then read the
 * account again once, because the ones they passed over don't come back.
 */
internal const val UNDERSTANDS = 3

@Dao
interface Tables {
    @Query("SELECT * FROM account") suspend fun account(): AccountRow?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: AccountRow)
    @Query("UPDATE account SET checked = :date") suspend fun checked(date: Long)
    @Query("UPDATE account SET missing = :from") suspend fun missing(from: Long?)

    @Query("SELECT * FROM position") suspend fun positions(): List<PositionRow>
    @Query("SELECT seq FROM position WHERE kind = :kind AND id = :id") suspend fun position(kind: Int, id: Long): Long?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: PositionRow)
    @Query("DELETE FROM position WHERE kind = :kind AND id = :id") suspend fun forget(kind: Int, id: Long)
    @Query("DELETE FROM position") suspend fun forgetPositions()
    /** Chats that aren't kept level, though the server's list names them. */
    @Query("SELECT chat FROM dialog WHERE listed AND chat NOT IN (SELECT id FROM position WHERE kind = 2)") suspend fun unclear(): List<Long>

    @Query("SELECT content FROM user WHERE id = :id") suspend fun user(id: Long): ByteArray?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: UserRow)
    @Query("SELECT id, content FROM user WHERE id IN (:ids)") suspend fun users(ids: Collection<Long>): List<UserRow>

    @Query("SELECT id FROM space") suspend fun spaces(): List<Long>
    @Query("SELECT content FROM space WHERE id = :id") suspend fun space(id: Long): ByteArray?
    @Query("SELECT * FROM space ORDER BY id") suspend fun allSpaces(): List<SpaceRow>
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: SpaceRow)
    @Query("DELETE FROM space WHERE id = :id") suspend fun removeSpace(id: Long)

    @Query("SELECT * FROM chat WHERE id = :id") suspend fun chat(id: Long): ChatRow?
    @Query("SELECT id FROM chat WHERE person = :person") suspend fun direct(person: Long): Long?
    @Query("SELECT person, id FROM chat WHERE person IS NOT NULL") suspend fun direct(): List<DirectRow>
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: ChatRow)
    @Query("DELETE FROM chat WHERE id = :id") suspend fun removeChat(id: Long)
    @Query("SELECT id FROM chat WHERE parent = :id") suspend fun children(id: Long): List<Long>
    @Query("SELECT id FROM chat WHERE space = :id") suspend fun inSpace(id: Long): List<Long>
    @Query("SELECT chat FROM dialog WHERE listed") suspend fun listed(): List<Long>

    @Query("SELECT * FROM dialog WHERE chat = :chat") suspend fun dialog(chat: Long): DialogRow?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: DialogRow)
    @Query("DELETE FROM dialog WHERE chat = :chat") suspend fun removeDialog(chat: Long)

    @Query(
        """SELECT c.id AS id, d.listed AS listed, c.content AS chat, d.content AS dialog, m.content AS newest, p.content AS person
        FROM dialog d JOIN chat c ON c.id = d.chat
        LEFT JOIN message m ON m.chat = c.id AND m.id = c.newest
        LEFT JOIN user p ON p.id = c.person
        WHERE d.listed""",
    )
    suspend fun list(): List<ListedRow>

    @Query(
        """SELECT c.id AS id, COALESCE(d.listed, 0) AS listed, c.content AS chat, COALESCE(d.content, x'') AS dialog, m.content AS newest, p.content AS person
        FROM chat c LEFT JOIN dialog d ON d.chat = c.id
        LEFT JOIN message m ON m.chat = c.id AND m.id = c.newest
        LEFT JOIN user p ON p.id = c.person
        WHERE c.id = :chat""",
    )
    suspend fun one(chat: Long): ListedRow?

    @Query("SELECT * FROM message WHERE chat = :chat AND id = :id") suspend fun message(chat: Long, id: Long): MessageRow?
    @Query("SELECT * FROM message WHERE chat = :chat AND id >= :from ORDER BY id DESC LIMIT :limit") suspend fun messages(chat: Long, from: Long, limit: Int): List<MessageRow>
    @Query("SELECT * FROM message WHERE chat = :chat AND id IN (:ids)") suspend fun messages(chat: Long, ids: Collection<Long>): List<MessageRow>
    @Query("SELECT id FROM message WHERE chat = :chat AND id >= :from AND instr(content, :mark) > 0 ORDER BY id DESC LIMIT :limit") suspend fun marked(chat: Long, from: Long, mark: ByteArray, limit: Int): List<Long>
    @Query("SELECT COUNT(*) FROM message WHERE chat = :chat AND id >= :from") suspend fun count(chat: Long, from: Long): Int
    @Query("SELECT id FROM message WHERE chat = :chat AND id BETWEEN :from AND :to") suspend fun ids(chat: Long, from: Long, to: Long): List<Long>
    @Query("SELECT * FROM message WHERE chat = :chat AND id >= :from AND id < :before ORDER BY id DESC LIMIT 1") suspend fun last(chat: Long, from: Long, before: Long): MessageRow?
    @Query("SELECT COUNT(*) FROM message WHERE chat = :chat AND id > :read AND counts") suspend fun unread(chat: Long, read: Long): Int
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: MessageRow)
    @Query("DELETE FROM message WHERE chat = :chat AND id = :id") suspend fun removeMessage(chat: Long, id: Long): Int
    @Query("SELECT MAX(id) FROM message WHERE chat = :chat AND date = :date") suspend fun lastAt(chat: Long, date: Long): Long?
    @Query("DELETE FROM message WHERE chat = :chat AND date < :before") suspend fun removeMessages(chat: Long, before: Long)
    @Query("DELETE FROM message WHERE chat = :chat AND id < :first AND id != :but") suspend fun removeBefore(chat: Long, first: Long, but: Long)

    @Query("SELECT * FROM outgoing WHERE chat = :chat ORDER BY place DESC") suspend fun outgoing(chat: Long): List<OutgoingRow>
    @Query("SELECT DISTINCT chat FROM outgoing WHERE NOT failed AND message IS NULL") suspend fun toSend(): List<Long>
    @Query("SELECT DISTINCT chat FROM outgoing WHERE failed") suspend fun stuck(): List<Long>
    @Query("SELECT * FROM outgoing WHERE chat = :chat AND NOT failed AND message IS NULL ORDER BY place") suspend fun waiting(chat: Long): List<OutgoingRow>
    @Query("SELECT * FROM outgoing WHERE NOT failed AND message IS NULL ORDER BY place") suspend fun waiting(): List<OutgoingRow>
    @Query("SELECT random FROM outgoing") suspend fun outgoing(): List<Long>
    @Query("SELECT * FROM outgoing WHERE message IS NOT NULL") suspend fun named(): List<OutgoingRow>
    @Query("SELECT COALESCE(MAX(place), 0) + 1 FROM outgoing") suspend fun nextPlace(): Long
    @Query("SELECT * FROM outgoing WHERE random = :random") suspend fun sending(random: Long): OutgoingRow?
    @Query("SELECT random FROM outgoing WHERE chat = :chat AND message = :message") suspend fun sentAs(chat: Long, message: Long): Long?
    @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun put(row: OutgoingRow)
    @Query("DELETE FROM outgoing WHERE random = :random") suspend fun removeOutgoing(random: Long)
    @Query("DELETE FROM outgoing WHERE chat = :chat") suspend fun removeAllOutgoing(chat: Long)
    @Query("DELETE FROM outgoing WHERE failed AND date < :before AND chat NOT IN (SELECT id FROM chat)") suspend fun abandon(before: Long)
}

@Database(
    version = 1,
    entities = [AccountRow::class, PositionRow::class, UserRow::class, SpaceRow::class, ChatRow::class, DialogRow::class, MessageRow::class, OutgoingRow::class],
)
abstract class InlineDatabase : RoomDatabase() {
    abstract fun tables(): Tables

    companion object {
        /** The app and the tests make the [builder] differently. The SQLite is ours on every phone, whatever the phone's own is. */
        fun open(builder: Builder<InlineDatabase>, io: CoroutineContext): InlineDatabase =
            builder.setDriver(BundledSQLiteDriver()).setQueryCoroutineContext(io).build()
    }
}
