import { compareInlineIds, type DialogID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind, type Dialog } from "../../database/models"
import { changedSince, changeRevision } from "./account-context"
import { countPastRead } from "./unread-count"

/*
 * A read shows here before the server has it, and a copy that is behind what
 * is here never moves it back (`readDialog`, `upsertDialog`). So what the
 * server has is kept beside it until the read is answered. Refused, the
 * dialog goes back to that.
 */

const ACTIVITY = ["unreadMentionsCount", "unreadReactionsCount", "unreadMentionIds", "unreadReactionIds"] as const

type OwnReads = {
  /** The dialog without the reads that are still to be answered. */
  server: Dialog
  /** What each of them made of it, the first first. */
  reads: Map<object, Dialog>
  /** The changes there were here with the last one. */
  at: number
}

const ownReads = new WeakMap<Db, Map<DialogID, OwnReads>>()

const past = (id: MessageID | undefined, other: MessageID | undefined) => id != null && (other == null || compareInlineIds(id, other) > 0)
const lastOf = ({ reads }: OwnReads) => [...reads.values()].at(-1)!

/** A dialog's count with the messages that came and went since `then` had its own. */
const recounted = (dialog: Dialog, then: Dialog, now: Dialog): Dialog => ({
  ...dialog,
  unreadCount: dialog.unreadCount == null ? undefined : Math.max(0, dialog.unreadCount + (now.unreadCount ?? 0) - (then.unreadCount ?? 0)),
})

export type ReadState = Pick<Dialog, "readMaxId" | "unreadCount" | "unreadMark" | (typeof ACTIVITY)[number]>

/** All of them, also those that are not set: the disk leaves those out. */
export const readStateOf = ({ readMaxId, unreadCount, unreadMark, unreadMentionsCount, unreadReactionsCount, unreadMentionIds, unreadReactionIds }: ReadState): ReadState =>
  ({ readMaxId, unreadCount, unreadMark, unreadMentionsCount, unreadReactionsCount, unreadMentionIds, unreadReactionIds })

/** What the server is known to have of a dialog: without what was read here and is not answered yet. */
export const readOnServer = (db: Db, dialog: Dialog): Dialog => {
  const own = ownReads.get(db)?.get(dialog.id)
  return own ? recounted(own.server, lastOf(own), dialog) : dialog
}

/**
 * `read` makes `after` of the dialog. `server`: what the server had before,
 * for a read that is made again after a restart and is in the dialog already.
 */
export const readHere = (db: Db, dialog: Dialog, after: Dialog, read: object, server = dialog) => {
  let dialogs = ownReads.get(db)
  if (!dialogs) ownReads.set(db, (dialogs = new Map()))
  const own = dialogs.get(dialog.id)
  const reads = new Map([...(own?.reads ?? [])].map(([other, made]) => [other, recounted(made, lastOf(own!), dialog)]))
  dialogs.set(dialog.id, { server: own ? readOnServer(db, dialog) : server, reads: reads.set(read, after), at: changeRevision(db) })
}

/** The server says how far a dialog is read, which may be behind what is read here. */
export const heardRead = (db: Db, id: DialogID, readMaxId: MessageID | undefined, unreadCount: number | undefined) => {
  const own = ownReads.get(db)?.get(id)
  const dialog = db.get(db.ref(DbObjectKind.Dialog, id))
  if (!own || !dialog || !past(readMaxId, own.server.readMaxId)) return
  // As it would have been then, so that what came since is not counted twice.
  own.server = recounted({ ...own.server, readMaxId, unreadCount, unreadMark: false }, dialog, lastOf(own))
}

/** `read` is answered. */
export const settleRead = (db: Db, id: DialogID | undefined, read: object) => {
  const own = id && ownReads.get(db)?.get(id)
  const made = own && own.reads.get(read)
  if (!made) return
  if (own.reads.size === 1) ownReads.get(db)!.delete(id)
  else {
    own.reads.delete(read)
    own.server = past(own.server.readMaxId, made.readMaxId) ? own.server : made
  }
}

/** `read` is refused: back to what the server has, unless another read is on its way or something got further meanwhile. */
export const refuseRead = (db: Db, id: DialogID | undefined, read: object) => {
  const own = id && ownReads.get(db)?.get(id)
  const made = own && own.reads.get(read)
  if (!made) return
  if (own.reads.size > 1) return void own.reads.delete(read)
  ownReads.get(db)!.delete(id)
  const dialog = db.get(db.ref(DbObjectKind.Dialog, id))
  if (!dialog) return
  const { server, at } = own
  const fields = Object.fromEntries(ACTIVITY.flatMap((field) => (changedSince(db, `dialog:${id}:${field}`, at) ? [] : [[field, server[field]]])))
  db.replace({
    ...dialog,
    ...fields,
    ...(dialog.readMaxId === made.readMaxId ? readUpTo(db, recounted(server, made, dialog)) : {}),
    ...(changedSince(db, `mark:${id}`, at) ? {} : { unreadMark: server.unreadMark }),
  })
}

const readUpTo = (db: Db, { chatId, readMaxId, unreadCount }: Dialog): Pick<Dialog, "readMaxId" | "unreadCount"> => ({
  readMaxId,
  unreadCount: (readMaxId == null ? undefined : countPastRead(db, chatId, readMaxId)) ?? unreadCount,
})
