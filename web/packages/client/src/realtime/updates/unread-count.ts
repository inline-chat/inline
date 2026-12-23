import { MessageSendMode, type Chat, type Message, type Peer, type Update } from "@inline-chat/protocol/core"
import { chatId, compareInlineIds, messageId, protocolId, userId, type ChatID, type DialogID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind, messageKey, type Message as DbMessage } from "../../database/models"
import { DbQueryPlanType } from "../../database/types"
import { syncBucketId } from "../sync/sync-types"

/**
 * The unread count of a chat has two sources: copies of its dialog, counted by
 * the server, and the messages that come and go in between, counted here.
 *
 * A copy does not say which messages are in it, only how far its chat was
 * (`Chat.seq`), and it can be older or newer than what is here: the server
 * sends a "chat opened" with the message counted ahead of the message itself,
 * a replayed one is from the day it happened, and an answer can be overtaken.
 * So each chat keeps how far its count reaches and what changed it since:
 *
 * - a change at or before that point is in the count already;
 * - a copy gets what changed after it put on top;
 * - a copy from further back than the changes known here says nothing.
 *
 * Kept beside the `Db`, as `account-context.ts` is. After a restart a count
 * reaches as far as the chat's sync cursor. When a write fails, the page is
 * read again with a new copy, which puts it right.
 */
type Reach = {
  /** The count has everything through here. */
  through: number
  /** The last copy: how far its chat was, and its newest message then. `changes` has everything since. */
  from: number
  last: MessageID | undefined
  /** Messages from others that came (1, or 0 for one that does not count) and counted ones that went (-1). */
  changes: { seq: number; id: MessageID; by: 1 | 0 | -1 }[]
  /** Messages that went, were never here and are not in the last copy: one still to come, from before they went, has them. */
  gone: { seq: number; id: MessageID }[]
}

/** A copy is a few seconds old at most when it gets here, unless it is a replay, which changes nothing. */
const KEPT_CHANGES = 200

const reaches = new WeakMap<Db, Map<ChatID, Reach>>()

/** How far sync has applied the chat's changes; 0 when it has not begun. */
export const chatCursor = (db: Db, id: ChatID): number => {
  const peerUserId = db.get(db.ref(DbObjectKind.Chat, id))?.peerUserId
  const peer: Peer = {
    type:
      peerUserId != null
        ? { oneofKind: "user", user: { userId: protocolId(peerUserId) } }
        : { oneofKind: "chat", chat: { chatId: protocolId(id) } },
  }
  return db.get(db.ref(DbObjectKind.SyncBucketState, syncBucketId({ kind: "chat", peer })))?.seq ?? 0
}

const reachOf = (db: Db, id: ChatID): Reach => {
  let chats = reaches.get(db)
  if (!chats) reaches.set(db, (chats = new Map()))
  let reach = chats.get(id)
  if (!reach) {
    const cursor = chatCursor(db, id)
    chats.set(id, (reach = { through: cursor, from: cursor, last: db.get(db.ref(DbObjectKind.Chat, id))?.lastMsgId, changes: [], gone: [] }))
  }
  return reach
}

const after = (id: MessageID, read: MessageID | undefined) => read == null || compareInlineIds(id, read) > 0

/** Whether a message shows on its chat's badge (InlineKit `Message.countsTowardUnread`): a service message only when the server says so. */
const counts = (message: Message) => (message.serviceMessage ? message.countsAsUnread === true : message.countsAsUnread !== false)

/** The same for a stored message, whose row has no such flag: the server marks the ones that do not count as silent. */
export const storedMessageCounts = (message: DbMessage) => !message.out && message.sendMode !== MessageSendMode.MODE_SILENT

/**
 * Count what a chat's next updates bring, before they apply. They come in the
 * chat's order, each once: a message stored earlier (its history was read
 * first) still counts.
 */
export const countUnread = (db: Db, updates: readonly Update[]) => {
  for (const { seq = 0, update } of updates) {
    if (update.oneofKind === "newMessage" && update.newMessage.message) {
      const { message } = update.newMessage
      const id = chatId(message.chatId)
      const reach = reachOf(db, id)
      if (seq <= reach.through) continue
      reach.through = seq
      if (!message.out) change(db, id, reach, { seq, id: messageId(message.id), by: counts(message) ? 1 : 0 })
    } else if (update.oneofKind === "deleteMessages") {
      const id = chatOfPeer(db, update.deleteMessages.peerId)
      if (!id) continue
      const reach = reachOf(db, id)
      if (seq <= reach.through) continue
      reach.through = seq
      for (const deleted of update.deleteMessages.messageIds.map(messageId)) {
        const did = counted(db, id, reach, deleted)
        // Of one that was never here nothing says whether it counted. Most do, so it counted where a copy has it.
        if (did ?? copyHas(reach, deleted)) change(db, id, reach, { seq, id: deleted, by: -1 })
        else if (did === undefined) reach.gone = [...reach.gone, { seq, id: deleted }].slice(-KEPT_CHANGES)
      }
    }
  }
}

const chatOfPeer = (db: Db, peer: Peer | undefined): ChatID | undefined => {
  if (peer?.type.oneofKind === "chat") return chatId(peer.type.chat.chatId)
  if (peer?.type.oneofKind !== "user") return undefined
  const other = userId(peer.type.user.userId)
  return db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Dialog, (dialog) => dialog.peerUserId === other)[0]?.chatId
}

const dialogOf = (db: Db, id: ChatID) =>
  db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Dialog, (dialog) => dialog.chatId === id)[0]

const change = (db: Db, id: ChatID, reach: Reach, entry: Reach["changes"][number]) => {
  reach.changes.push(entry)
  if (reach.changes.length > KEPT_CHANGES) {
    const oldest = reach.changes.shift()!
    reach.from = oldest.seq
    if (oldest.by >= 0) reach.last = oldest.id
  }
  const dialog = entry.by === 0 ? undefined : dialogOf(db, id)
  if (!dialog || !after(entry.id, dialog.readMaxId)) return
  db.update({ ...dialog, unreadCount: Math.max(0, (dialog.unreadCount ?? 0) + entry.by) })
}

/** Whether a message that is going counted. One from before what is known here is judged by its row; undefined when it has none. */
const counted = (db: Db, chat: ChatID, reach: Reach, id: MessageID): boolean | undefined => {
  const known = reach.changes.filter((entry) => entry.id === id).at(-1)
  if (known) return known.by === 1
  const row = db.get(db.ref(DbObjectKind.Message, messageKey(chat, id)))
  return row && storedMessageCounts(row)
}

/** Whether the last copy was made when the message was there already. */
const copyHas = (reach: Reach, id: MessageID) => reach.last != null && !after(id, reach.last)

const changesPast = (reach: Reach, read: MessageID | undefined, base: number) =>
  reach.changes.reduce((count, entry) => (after(entry.id, read) ? Math.max(0, count + entry.by) : count), base)

/**
 * The count a copy of the dialog gives now, with what changed after it on top.
 * `chat` is the chat as it was then. Undefined when the copy is from before
 * what is known here, or does not say.
 */
export const countFromCopy = (
  db: Db,
  id: ChatID,
  chat: Pick<Chat, "seq" | "lastMsgId"> | undefined,
  copy: { unreadCount: number; readMaxId: MessageID | undefined },
): number | undefined => {
  const reach = reachOf(db, id)
  const seq = chat?.seq
  if (!seq || seq < reach.from) return undefined
  reach.from = seq
  reach.last = chat.lastMsgId == null ? undefined : messageId(chat.lastMsgId)
  reach.through = Math.max(reach.through, seq)
  const gone = reach.gone.filter((entry) => entry.seq > seq)
  reach.gone = gone.filter((entry) => !copyHas(reach, entry.id))
  reach.changes = [
    ...gone.filter((entry) => copyHas(reach, entry.id)).map((entry) => ({ ...entry, by: -1 as const })),
    ...reach.changes.filter((entry) => entry.seq > seq),
  ].sort((left, right) => left.seq - right.seq)
  return changesPast(reach, copy.readMaxId, copy.unreadCount)
}

/** The count of a chat whose dialog is made here, of which nothing was read: every message that came since the chat was made. */
export const countOfNewChat = (db: Db, id: ChatID): number => changesPast(reachOf(db, id), undefined, 0)

/**
 * The count of a chat read up to `read`: what came after it. The server's own
 * does not say which messages it has: one can be on its way here still, or
 * have come since. It is only for a read that leaves some from before the
 * last copy: undefined then.
 */
export const countPastRead = (db: Db, id: ChatID, read: MessageID): number | undefined => {
  const reach = reachOf(db, id)
  // One being sent has a negative ID: it does not say where the chat's others end.
  const has = (last: MessageID | undefined) => last == null || (BigInt(last) > 0n && !after(last, read))
  // The copy's last message can be deleted since. The chat's row has the one before it, once sync is as far as the copy.
  const pastCopy = has(reach.last) || (chatCursor(db, id) >= reach.from && has(db.get(db.ref(DbObjectKind.Chat, id))?.lastMsgId))
  return pastCopy ? changesPast(reach, read, 0) : undefined
}

/**
 * Reads of dialogs that are not here yet. A read is sent with no place in the
 * account's order, so it can overtake the "chat opened" that brings its
 * dialog, still as unread as it was then.
 */
const earlyReads = new WeakMap<Db, Map<DialogID, { read: MessageID; unreadCount: number }>>()

/**
 * The account read a dialog up to `read`, on any device; `unreadCount` is what
 * the server counted then. The frontier only moves forward (InlineKit's
 * `UpdateReadMaxId.apply`): a replayed or reordered read has the count of its
 * own moment, and one at the frontier must not erase messages counted since,
 * nor a later mark as unread.
 */
export const readDialog = (db: Db, id: DialogID, read: MessageID, unreadCount: number) => {
  const dialog = db.get(db.ref(DbObjectKind.Dialog, id))
  if (!dialog) {
    let early = earlyReads.get(db)
    if (!early) earlyReads.set(db, (early = new Map()))
    if (after(read, early.get(id)?.read)) early.set(id, { read, unreadCount })
  } else if (after(read, dialog.readMaxId)) {
    db.update({ ...dialog, readMaxId: read, unreadCount: countPastRead(db, dialog.chatId, read) ?? unreadCount, unreadMark: false })
  }
}

/** A dialog is here now: with it, what was read of it before. */
export const applyEarlyRead = (db: Db, id: DialogID) => {
  const early = earlyReads.get(db)?.get(id)
  if (!early) return
  earlyReads.get(db)!.delete(id)
  readDialog(db, id, early.read, early.unreadCount)
}

/**
 * The chat's history from before `before` (seconds) is about to go: the unread
 * messages in it that counted leave the count. `hydrateDeletedMessages` read
 * their rows into memory.
 */
export const countTrimmed = (db: Db, id: ChatID, seq: number | undefined, before: number) => {
  const reach = reachOf(db, id)
  if (!seq || seq <= reach.from) return
  const read = dialogOf(db, id)?.readMaxId
  const going = db.queryCollection(
    DbQueryPlanType.Objects,
    DbObjectKind.Message,
    (message) => message.chatId === id && BigInt(message.messageId) > 0n && (message.date ?? before) < before && after(message.messageId, read),
  )
  for (const message of going) {
    if (counted(db, id, reach, message.messageId)) change(db, id, reach, { seq, id: message.messageId, by: -1 })
  }
}

/** Every message a chat had by `seq` is gone: like a copy that counted none. */
export const countCleared = (db: Db, id: ChatID, seq: number | undefined) => {
  const dialog = dialogOf(db, id)
  if (!dialog) return
  const unreadCount = countFromCopy(db, id, { seq }, { unreadCount: 0, readMaxId: dialog.readMaxId })
  if (unreadCount !== undefined) db.update({ ...dialog, unreadCount })
}
