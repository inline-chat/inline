import {
  DialogNotificationSettings_Mode,
  type Dialog as ProtocolDialog,
  type DialogFolder as ProtocolDialogFolder,
  type DialogNotificationSettings,
  type UpdateUnreadActivity,
} from "@inline-chat/protocol/core"
import { inlineId, messageId, type DialogID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import {
  DbObjectKind,
  type Dialog,
  type DialogFolder,
  type DialogNotificationMode,
} from "../../database/models"
import { changedSince, forgetChange, noteChange } from "./account-context"

/*
 * Per-dialog state the sidebar and notifications need: notification mode,
 * folder, translation and unread activity (mentions and reactions), after
 * InlineKit's `Dialog` columns and `ChatActivityItem`.
 */

/** What the account has set of a dialog. How far it is read, and its mark as unread, are not here. */
const DIALOG_STATE = [
  "archived",
  "pinned",
  "open",
  "order",
  "pinnedOrder",
  "chatListHidden",
  "followMode",
  "collapsedMaxId",
  "notificationMode",
  "folderId",
  "translationEnabled",
  "unreadMentionsCount",
  "unreadReactionsCount",
  "unreadMentionIds",
  "unreadReactionIds",
] as const satisfies readonly (keyof Dialog)[]

export type DialogStateField = (typeof DIALOG_STATE)[number]
export type DialogState = Partial<Pick<Dialog, DialogStateField>>

/** These changed: a copy of the dialog asked for before may still have them as they were (`upsertDialog`). */
export const noteDialogState = (db: Db, dialog: Dialog, fields: readonly DialogStateField[]) => {
  for (const field of fields) noteChange(db, `dialog:${dialog.id}:${field}`)
}

export const changeDialog = (db: Db, dialog: Dialog, change: DialogState) => {
  noteDialogState(db, dialog, Object.keys(change) as DialogStateField[])
  db.replace({ ...dialog, ...change })
}

/** Whether anything the account has set of a dialog, or how far it is read, changed since `asked`. */
export const dialogChangedSince = (db: Db, id: DialogID, asked: number) =>
  [`dialog:${id}` as const, `mark:${id}` as const, ...DIALOG_STATE.map((field) => `dialog:${id}:${field}` as const)].some((change) =>
    changedSince(db, change, asked),
  )

/** What changed of a dialog since `asked`, as it is now. */
export const dialogStateSince = (db: Db, dialog: Dialog, asked: number | undefined): DialogState =>
  Object.fromEntries(
    DIALOG_STATE.flatMap((field) => (changedSince(db, `dialog:${dialog.id}:${field}`, asked) ? [[field, dialog[field]]] : [])),
  )

/** Mark a dialog as unread, or take the mark away, ahead of the record of that. */
export const markDialog = (db: Db, dialog: Dialog, unreadMark: boolean) => {
  noteChange(db, `mark:${dialog.id}`)
  db.replace({ ...dialog, unreadMark })
}

/** The marks made here that are still to be answered: the last one of each dialog, by who made it. */
const ownMarks = new WeakMap<Db, Map<DialogID, object>>()

const ownMarksOf = (db: Db) => {
  let marks = ownMarks.get(db)
  if (!marks) ownMarks.set(db, (marks = new Map()))
  return marks
}

/** This device marks a dialog as unread, or reads one that is marked. That stays until it is answered (`settleMark`). */
export const markHere = (db: Db, dialog: Dialog, unreadMark: boolean, change: object) => {
  ownMarksOf(db).set(dialog.id, change)
  markDialog(db, dialog, unreadMark)
}

/** `change` is answered. Whether another one was made here since, and is still to be: the mark is that one's then. */
export const settleMark = (db: Db, id: DialogID | undefined, change: object): boolean => {
  if (id === undefined) return false
  const marks = ownMarksOf(db)
  if (marks.get(id) === change) marks.delete(id)
  return marks.has(id)
}

/** Whether the mark is newer than what was asked for at `asked`: it changed since, or was made here and is still to be answered. */
export const markIsNewer = (db: Db, id: DialogID, asked: number | undefined): boolean =>
  ownMarksOf(db).has(id) || changedSince(db, `mark:${id}`, asked)

/**
 * The mark as unread after a replayed record that sets it. One that is newer
 * than the page stays, until the page gets to the record of it: what follows
 * there is newer again. `older`: the record is known to be from before it.
 */
export const markAfterReplay = (
  db: Db,
  dialog: Dialog,
  unreadMark: boolean,
  asked: number | undefined,
  older = false,
): boolean => {
  if (!markIsNewer(db, dialog.id, asked)) return unreadMark
  const stored = dialog.unreadMark === true
  if (stored === unreadMark && !older) {
    forgetChange(db, `mark:${dialog.id}`)
    ownMarksOf(db).delete(dialog.id)
  }
  return stored
}

/** Absent settings, or an unspecified mode, follow the global settings. */
export const dialogNotificationMode = (
  settings: DialogNotificationSettings | undefined,
): DialogNotificationMode | undefined => {
  switch (settings?.mode) {
    case DialogNotificationSettings_Mode.ALL:
      return "all"
    case DialogNotificationSettings_Mode.MENTIONS:
      return "mentions"
    case DialogNotificationSettings_Mode.NONE:
      return "none"
    default:
      return undefined
  }
}

export const protocolDialogNotificationMode = (
  mode: DialogNotificationMode | undefined,
): DialogNotificationSettings | undefined => {
  switch (mode) {
    case "all":
      return { mode: DialogNotificationSettings_Mode.ALL }
    case "mentions":
      return { mode: DialogNotificationSettings_Mode.MENTIONS }
    case "none":
      return { mode: DialogNotificationSettings_Mode.NONE }
    default:
      return undefined
  }
}

/**
 * The fields a full dialog snapshot carries for this state. Notification
 * mode, folder and translation are authoritative (absent means unset);
 * activity counts are absent when the server did not compute them, so the
 * stored value is kept.
 */
export const dialogSnapshotState = (
  dialog: ProtocolDialog,
  existing: Dialog | undefined,
): Pick<
  Dialog,
  | "notificationMode"
  | "folderId"
  | "translationEnabled"
  | "unreadMentionsCount"
  | "unreadReactionsCount"
  | "unreadMentionIds"
  | "unreadReactionIds"
> => {
  const mentions = dialog.unreadMentionsCount ?? existing?.unreadMentionsCount
  const reactions = dialog.unreadReactionsCount ?? existing?.unreadReactionsCount
  return {
    notificationMode: dialogNotificationMode(dialog.notificationSettings),
    folderId: dialog.folderId == null ? undefined : inlineId(dialog.folderId),
    translationEnabled: dialog.translationEnabled ?? undefined,
    unreadMentionsCount: mentions,
    unreadReactionsCount: reactions,
    unreadMentionIds: mentions === 0 ? undefined : existing?.unreadMentionIds,
    unreadReactionIds: reactions === 0 ? undefined : existing?.unreadReactionIds,
  }
}

export const dialogFolderModel = (folder: ProtocolDialogFolder): DialogFolder => ({
  kind: DbObjectKind.DialogFolder,
  id: inlineId(folder.id),
  ...(folder.title != null ? { title: folder.title } : {}),
  order: folder.order,
  ...(folder.emoji != null ? { emoji: folder.emoji } : {}),
  ...(folder.pinnedOrder != null ? { pinnedOrder: folder.pinnedOrder } : {}),
})

export const putDialogFolder = (db: Db, folder: ProtocolDialogFolder) => {
  db.replace(dialogFolderModel(folder))
}

const mergeIds = (
  current: readonly MessageID[] | undefined,
  add: readonly bigint[],
  remove: ReadonlySet<string>,
) => {
  const ids = new Set((current ?? []).filter((id) => !remove.has(String(id))))
  for (const id of add) {
    if (!remove.has(String(id))) ids.add(messageId(id))
  }
  const sorted = Array.from(ids).sort((left, right) =>
    BigInt(left) < BigInt(right) ? -1 : BigInt(left) > BigInt(right) ? 1 : 0,
  )
  return sorted.length > 0 ? sorted : undefined
}

/**
 * Apply `unreadActivity` to a stored dialog. Counts are the server's after
 * the change; message IDs are added and cleared as sets, so a duplicate
 * delivery changes nothing. Clearing wins over adding in the same update.
 */
export const applyUnreadActivity = (
  db: Db,
  dialog: Dialog,
  update: UpdateUnreadActivity,
) => {
  const cleared = new Set(update.clearedMessageIds.map(String))
  changeDialog(db, dialog, {
    unreadMentionsCount: update.unreadMentionsCount,
    unreadReactionsCount: update.unreadReactionsCount,
    unreadMentionIds:
      update.unreadMentionsCount === 0
        ? undefined
        : mergeIds(dialog.unreadMentionIds, update.unreadMentionIds, cleared),
    unreadReactionIds:
      update.unreadReactionsCount === 0
        ? undefined
        : mergeIds(dialog.unreadReactionIds, update.unreadReactionIds, cleared),
  })
}
