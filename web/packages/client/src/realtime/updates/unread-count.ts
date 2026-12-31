import { MessageSendMode, type Chat, type Message, type Peer, type Update } from "@inline-chat/protocol/core"
import { chatId, compareInlineIds, messageId, protocolId, userId, type ChatID, type DialogID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind, messageKey, type Message as DbMessage } from "../../database/models"
import { DbQueryPlanType } from "../../database/types"
import { syncBucketId } from "../sync/sync-types"
import { noteChange } from "./account-context"
import { markAfterReplay } from "./dialog-state"
import { heardRead } from "./own-reads"

/**
 * The unread count of a chat has two sources: copies of its dialog, counted by
 * the server, and the messages that come and go in between, counted here.
 *
 * A copy does not say which messages are in it, only how far its chat was
 * (`Chat.seq`), and it can be older or newer than what is here: the server
 * sends a "chat opened" with the message counted ahead of the message itself,
 * a replayed one is from the day it happened, and an answer can be overtaken.
 * So each chat keeps the place of its last copy, and what came and went:
 *
 * - a change at or before the last copy is in the count already;
 * - a copy gets what changed after it put on top;
 * - one from before the last copy, or from before the changes kept, says nothing.
 *
 * The changes go on through the copies, one ahead of sync included: a read on
 * another device that leaves some unread is counted from them.
 *
 * Kept beside the `Db`, as `account-context.ts` is. After a restart a count
 * reaches as far as the chat's sync cursor. When a write fails, the page is
 * read again with a new copy, which puts it right.
 */
type Reach = {
  /** The last copy: how far its chat was, and its newest message then. */
  copy: { seq: number; last: MessageID | undefined }
  /** Messages from others that came (1), counted ones that went (-1), and ones that do not count (0). */
  changes: { seq: number; id: MessageID; by: 1 | 0 | -1 }[]
  /** `changes` has everything after `from`, when the chat's newest message was `last`, and up to `known`, where sync is. */
  from: number
  last: MessageID | undefined
  known: number
  /** Messages that went, were never here and are not in the last copy: one still to come, from before they went, has them. */
  gone: { seq: number; id: MessageID }[]
  /** Goes up when the count changes by a message that came or went, here or in a copy (`countMoment`). */
  revision: number
}

/** A copy is a few seconds old at most when it gets here, unless it is a replay, which changes nothing. */
const KEPT_CHANGES = 200

const reaches = new WeakMap<Db, Map<ChatID, Reach>>()

export const peerOfChat = (db: Db, id: ChatID): Peer => {
  const peerUserId = db.get(db.ref(DbObjectKind.Chat, id))?.peerUserId
  return {
    type:
      peerUserId != null
        ? { oneofKind: "user", user: { userId: protocolId(peerUserId) } }
        : { oneofKind: "chat", chat: { chatId: protocolId(id) } },
  }
}

/** How far sync has applied the chat's changes; 0 when it has not begun. */
export const chatCursor = (db: Db, id: ChatID): number =>
  db.get(db.ref(DbObjectKind.SyncBucketState, syncBucketId({ kind: "chat", peer: peerOfChat(db, id) })))?.seq ?? 0

const reachOf = (db: Db, id: ChatID): Reach => {
  let chats = reaches.get(db)
  if (!chats) reaches.set(db, (chats = new Map()))
  const reach = chats.get(id)
  const cursor = chatCursor(db, id)
  if (reach && cursor <= reach.known) return reach
  // New, or sync went on from a snapshot: what came in between is not known.
  const last = db.get(db.ref(DbObjectKind.Chat, id))?.lastMsgId
  const next: Reach = {
    copy: reach && reach.copy.seq >= cursor ? reach.copy : { seq: cursor, last },
    changes: [],
    from: cursor,
    last,
    known: cursor,
    gone: reach?.gone ?? [],
    revision: reach ? reach.revision + 1 : 0,
  }
  chats.set(id, next)
  return next
}

/** Another message is about to be the chat's last, ahead of sync maybe. What is known of its messages starts at the one here. */
export const startCount = (db: Db, id: ChatID) => void reachOf(db, id)

const after = (id: MessageID, read: MessageID | undefined) => read == null || compareInlineIds(id, read) > 0

/** Whether a message shows on its chat's badge (InlineKit `Message.countsTowardUnread`): a service message only when the server says so. */
const counts = (message: Message) => (message.serviceMessage ? message.countsAsUnread === true : message.countsAsUnread !== false)

/** The same for a stored message, whose row has no such flag: the server marks the ones that do not count as silent. */
export const storedMessageCounts = (message: DbMessage) => !message.out && message.sendMode !== MessageSendMode.MODE_SILENT

/**
 * Count what the next page of a chat's updates brings, before they apply.
 * They come in the chat's order, each once: a message stored earlier (its
 * history was read first) still counts. `through` is how far the page goes.
 */
export const countUnread = (db: Db, peer: Peer, updates: readonly Update[], through: number) => {
  for (const { seq = 0, update } of updates) {
    if (update.oneofKind === "newMessage" && update.newMessage.message) {
      const { message } = update.newMessage
      const id = chatId(message.chatId)
      const reach = reachOf(db, id)
      if (seq > reach.known && !message.out) record(db, id, reach, { seq, id: messageId(message.id), by: counts(message) ? 1 : 0 })
    } else if (update.oneofKind === "deleteMessages") {
      const id = chatOfPeer(db, update.deleteMessages.peerId)
      if (!id) continue
      const reach = reachOf(db, id)
      if (seq <= reach.known) continue
      for (const deleted of update.deleteMessages.messageIds.map(messageId)) {
        const did = counted(db, id, reach, deleted)
        // Of one that was never here nothing says whether it counted. Most do, so it counted where a copy has it.
        if (did !== undefined || copyHas(reach, deleted)) record(db, id, reach, { seq, id: deleted, by: did === false ? 0 : -1 })
        else if (seq > reach.copy.seq) reach.gone = [...reach.gone, { seq, id: deleted }].slice(-KEPT_CHANGES)
      }
    }
  }
  const id = chatOfPeer(db, peer)
  const reach = id && reachOf(db, id)
  if (reach) reach.known = Math.max(reach.known, through)
}

const chatOfPeer = (db: Db, peer: Peer | undefined): ChatID | undefined => {
  if (peer?.type.oneofKind === "chat") return chatId(peer.type.chat.chatId)
  if (peer?.type.oneofKind !== "user") return undefined
  const other = userId(peer.type.user.userId)
  return db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Dialog, (dialog) => dialog.peerUserId === other)[0]?.chatId
}

const dialogOf = (db: Db, id: ChatID) =>
  db.queryCollection(DbQueryPlanType.Objects, DbObjectKind.Dialog, (dialog) => dialog.chatId === id)[0]

/** Note what came or went, and count it when the last copy is from before. */
const record = (db: Db, id: ChatID, reach: Reach, entry: Reach["changes"][number]) => {
  reach.changes.push(entry)
  if (reach.changes.length > KEPT_CHANGES) {
    const oldest = reach.changes.shift()!
    reach.from = oldest.seq
    if (oldest.by >= 0 && after(oldest.id, reach.last)) reach.last = oldest.id
  }
  if (entry.by === 0 || entry.seq <= reach.copy.seq) return
  reach.revision += 1
  const dialog = dialogOf(db, id)
  if (!dialog || !after(entry.id, dialog.readMaxId)) return
  db.update({ ...dialog, unreadCount: Math.max(0, (dialog.unreadCount ?? 0) + entry.by) })
}

/**
 * Whether a message that is going counted: false for one that is gone already,
 * which the deletion of several can name again. One from before what is known
 * here is judged by its row; undefined when it has none.
 */
const counted = (db: Db, chat: ChatID, reach: Reach, id: MessageID): boolean | undefined => {
  const known = reach.changes.filter((entry) => entry.id === id).at(-1)
  if (known) return known.by === 1
  const row = db.get(db.ref(DbObjectKind.Message, messageKey(chat, id)))
  return row && storedMessageCounts(row)
}

/** Whether the last copy was made when the message was there already. */
const copyHas = (reach: Reach, id: MessageID) => reach.copy.last != null && !after(id, reach.copy.last)

/** The counted messages after `read` that came in `changes` and are there still. */
const countKnown = (reach: Reach, read: MessageID | undefined): number => {
  const there = new Set<MessageID>()
  for (const { id, by } of reach.changes) {
    if (by === 1 && after(id, read)) there.add(id)
    else there.delete(id)
  }
  return there.size
}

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
  if (chat?.seq == null || chat.seq < Math.max(reach.from, reach.copy.seq)) return undefined
  const { seq } = chat
  if (seq > Math.max(reach.known, reach.copy.seq)) reach.revision += 1
  reach.copy = { seq, last: chat.lastMsgId == null ? undefined : messageId(chat.lastMsgId) }
  const gone = reach.gone.filter((entry) => entry.seq > seq)
  reach.gone = gone.filter((entry) => !copyHas(reach, entry.id))
  const had = gone.filter((entry) => copyHas(reach, entry.id)).map((entry) => ({ ...entry, by: -1 as const }))
  if (had.length > 0) reach.changes = [...had, ...reach.changes].sort((left, right) => left.seq - right.seq)
  return reach.changes.reduce(
    (count, entry) => (entry.seq > seq && after(entry.id, copy.readMaxId) ? Math.max(0, count + entry.by) : count),
    copy.unreadCount,
  )
}

/** The count of a chat whose dialog is made here, of which nothing was read: every message that came since the chat was made. */
export const countOfNewChat = (db: Db, id: ChatID): number => countKnown(reachOf(db, id), undefined)

/**
 * The count of a chat read up to `read`: what came after it. The server's own
 * does not say which messages it has: one can be on its way here still, or
 * have come since. It is only for a read that leaves some from before what is
 * known here message by message: undefined then.
 */
export const countPastRead = (db: Db, id: ChatID, read: MessageID): number | undefined => {
  const reach = reachOf(db, id)
  // One being sent has a negative ID: it does not say where the chat's others end.
  const has = (last: MessageID | undefined) => last == null || (BigInt(last) > 0n && !after(last, read))
  const hasLast = () => has(db.get(db.ref(DbObjectKind.Chat, id))?.lastMsgId)
  // Sync as far as the last copy knows all that came since `last`, and which one is the chat's last now.
  const all = has(reach.copy.last) || (reach.known >= reach.copy.seq && (has(reach.last) || hasLast()))
  return all ? countKnown(reach, read) : undefined
}

/** A moment in a chat's count, to tell later whether it is still a count of the same messages. */
export type CountMoment = { revision: number; last: MessageID | undefined }

export const countMoment = (db: Db, id: ChatID): CountMoment => ({
  revision: reachOf(db, id).revision,
  last: db.get(db.ref(DbObjectKind.Chat, id))?.lastMsgId,
})

/**
 * Whether no message that counts came or went since then. One that a page of
 * history brought is not in the count yet, and may be in the server's. The
 * account's own never count.
 */
export const countsTheSame = (db: Db, id: ChatID, since: CountMoment): boolean => {
  const { revision, last } = countMoment(db, id)
  if (revision !== since.revision) return false
  return last === since.last || (last != null && db.get(db.ref(DbObjectKind.Message, messageKey(id, last)))?.out === true)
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
 * nor a later mark as unread. Only a read replayed in the account's order
 * (`replay`, with when its page was asked for) takes the mark away wherever
 * the frontier is: a mark made before it was replayed just now, and one made
 * after it is still to come, or newer than the page (`markAfterReplay`).
 */
export const readDialog = (
  db: Db,
  id: DialogID,
  read: MessageID,
  unreadCount: number,
  replay?: { asked: number | undefined },
) => {
  const dialog = db.get(db.ref(DbObjectKind.Dialog, id))
  if (!dialog) {
    let early = earlyReads.get(db)
    if (!early) earlyReads.set(db, (early = new Map()))
    if (after(read, early.get(id)?.read)) early.set(id, { read, unreadCount })
    return
  }
  heardRead(db, id, read, unreadCount)
  const forward = after(read, dialog.readMaxId)
  if (!forward && !replay) return
  noteChange(db, `${replay ? "replay" : "mark"}:${id}`)
  // A replayed read that gets less far than one heard of is from before it.
  const older = !forward && read !== dialog.readMaxId
  const unreadMark = replay ? markAfterReplay(db, dialog, false, replay.asked, older) : false
  if (!forward && unreadMark === (dialog.unreadMark ?? false)) return
  db.update({
    ...dialog,
    ...(forward ? { readMaxId: read, unreadCount: countPastRead(db, dialog.chatId, read) ?? unreadCount } : {}),
    unreadMark,
  })
}

/** A dialog is here now: with it, what was read of it before. */
export const applyEarlyRead = (db: Db, id: DialogID) => {
  const early = earlyReads.get(db)?.get(id)
  if (!early) return
  earlyReads.get(db)!.delete(id)
  readDialog(db, id, early.read, early.unreadCount)
}

/**
 * The answer to a deletion is about to apply, ahead of its place in the chat's
 * updates. The rows go with it, and they say whether the messages counted.
 */
export const countDeleted = (db: Db, id: ChatID, seq: number | undefined, messageIds: Iterable<MessageID>) => {
  const reach = reachOf(db, id)
  if (!seq || seq <= reach.known) return
  for (const deleted of messageIds) {
    const did = counted(db, id, reach, deleted)
    if (did !== undefined) record(db, id, reach, { seq, id: deleted, by: did ? -1 : 0 })
  }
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
    if (counted(db, id, reach, message.messageId)) record(db, id, reach, { seq, id: message.messageId, by: -1 })
  }
}

/** Every message a chat had by `seq` is gone: like a copy that counted none. */
export const countCleared = (db: Db, id: ChatID, seq: number | undefined) => {
  const reach = reachOf(db, id)
  if (seq && seq > reach.from) {
    Object.assign(reach, { from: seq, last: undefined, changes: reach.changes.filter((entry) => entry.seq > seq) })
  }
  const dialog = dialogOf(db, id)
  if (!dialog) return
  const unreadCount = countFromCopy(db, id, { seq }, { unreadCount: 0, readMaxId: dialog.readMaxId })
  if (unreadCount !== undefined) db.update({ ...dialog, unreadCount })
}
