/**
 * Where a chat or a folder put somewhere else in the sidebar goes: one new
 * order string between those of its neighbors ("fractional indexes", as the
 * server and the Mac make them), so one call moves it and no other changes. A
 * folder's chats have their orders between its own and the next one's. Beside an
 * order that is missing, not the server's (`~local:…`, a change on its way) or
 * out of turn there is no such place, and the move is refused, as on the Mac.
 */
import type { Intent, SidebarNeighbor } from "@inline/core-protocol"
import { inlineId } from "@inline/ids"
import type { Db } from "../database"
import { DbObjectKind, type Dialog, type DialogFolder } from "../database/models"
import { DbQueryPlanType } from "../database/types"
import type { UpdateDialogOrderContext } from "../realtime/transactions/update-dialog-order"
import { dialogForChat } from "./peers"

const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
/** The longest order the server takes. */
const MAX_LENGTH = 128

/** An order after `left` and before `right`; undefined when there is none. Leave out the end that is open. */
export const orderBetween = (left: string | undefined, right: string | undefined): string | undefined => {
  if ((left !== undefined && !/^[0-9A-Za-z]+$/.test(left)) || (right !== undefined && !/^[0-9A-Za-z]+$/.test(right))) return undefined
  let order = ""
  while (order.length < MAX_LENGTH) {
    const at = order.length
    const low = left !== undefined && at < left.length ? ALPHABET.indexOf(left[at]!) : 0
    const high = right !== undefined && at < right.length ? ALPHABET.indexOf(right[at]!) : ALPHABET.length - 1
    if (high - low > 1) {
      order += ALPHABET[Math.floor((low + high) / 2)]
      return (left === undefined || left < order) && (right === undefined || order < right) ? order : undefined
    }
    order += ALPHABET[low]
  }
  return undefined
}

type Move<Kind extends Intent["kind"]> = Omit<Extract<Intent, { kind: Kind }>, "kind">
/** What `updateDialogOrder` sends. */
export type DialogPlace = Pick<UpdateDialogOrderContext, "pinned" | "order" | "pinnedOrder" | "destination">

const folderOf = (db: Db, id: string): DialogFolder | undefined => db.get(db.ref(DbObjectKind.DialogFolder, inlineId(id)))

const dialogsWhere = (db: Db, match: (dialog: Dialog) => boolean) =>
  db.queryCollection<DbObjectKind.Dialog, Dialog, DbQueryPlanType.Objects>(DbQueryPlanType.Objects, DbObjectKind.Dialog, match)

const folders = (db: Db) =>
  db.queryCollection<DbObjectKind.DialogFolder, DialogFolder, DbQueryPlanType.Objects>(DbQueryPlanType.Objects, DbObjectKind.DialogFolder, () => true)

const isOrder = (order: string | undefined): order is string => order !== undefined && /^[0-9A-Za-z]+$/.test(order)

const ordersIn = (db: Db, folder: DialogFolder, without?: Dialog) =>
  dialogsWhere(db, (dialog) => dialog.folderId === folder.id && dialog.id !== without?.id).flatMap(({ order }) => (isOrder(order) ? [order] : []))

/** The orders in use among what is pinned, or is not, outside of any folder but this chat's. */
const rootOrders = (db: Db, pinned: boolean, without?: Dialog | DialogFolder): string[] =>
  [
    ...dialogsWhere(db, (dialog) => (dialog.pinned === true) === pinned && (pinned || dialog.open === true) && !dialog.folderId),
    ...folders(db).filter((folder) => (folder.pinnedOrder !== undefined) === pinned),
  ].flatMap((row) => {
    const order = pinned ? row.pinnedOrder : row.order
    return (row.kind === without?.kind && row.id === without.id) || !isOrder(order) ? [] : [order]
  })

const least = (orders: readonly string[]): string | undefined => orders.reduce<string | undefined>((a, b) => (a === undefined || b < a ? b : a), undefined)
const most = (orders: readonly string[]): string | undefined => orders.reduce<string | undefined>((a, b) => (a === undefined || b > a ? b : a), undefined)

/**
 * Between two neighbors outside of any folder; undefined when there is no such
 * place. What goes below a folder goes below its chats too.
 */
const betweenRoots = (db: Db, pinned: boolean, after: SidebarNeighbor | undefined, before: SidebarNeighbor | undefined): string | undefined => {
  const orderOf = (neighbor: SidebarNeighbor, above: boolean): string | undefined => {
    if (typeof neighbor !== "string") {
      const folder = folderOf(db, neighbor.folderId)
      if (!folder || (folder.pinnedOrder !== undefined) !== pinned) return undefined
      if (pinned) return folder.pinnedOrder
      return above ? most([folder.order, ...ordersIn(db, folder)]) : folder.order
    }
    const dialog = dialogForChat(db, neighbor)
    return dialog && (dialog.pinned === true) === pinned ? (pinned ? dialog.pinnedOrder : dialog.order) : undefined
  }
  const [low, high] = [after === undefined ? undefined : orderOf(after, true), before === undefined ? undefined : orderOf(before, false)]
  if ((after !== undefined && low === undefined) || (before !== undefined && high === undefined)) return undefined
  // What is next may stand among the folder's chats: put there while the folder was pinned, say. Then below the folder is enough.
  return orderBetween(low, high) ?? (typeof after === "object" && !pinned ? orderBetween(folderOf(db, after.folderId)?.order, high) : undefined)
}

/** Between two chats of a folder, at its end without them. */
const inFolder = (db: Db, dialog: Dialog, folder: DialogFolder, move: Move<"moveDialog">): string | undefined => {
  const orderOf = (neighbor: SidebarNeighbor | undefined) => {
    const beside = typeof neighbor === "string" ? dialogForChat(db, neighbor) : undefined
    return beside?.folderId === folder.id ? beside.order : undefined
  }
  const [after, before] = [orderOf(move.after), orderOf(move.before)]
  if ((move.after !== undefined && after === undefined) || (move.before !== undefined && before === undefined)) return undefined
  const low = after ?? (move.before === undefined ? most([folder.order, ...ordersIn(db, folder, dialog)]) : folder.order)
  const next = before ?? least(rootOrders(db, false, dialog).filter((order) => order > low!))
  return orderBetween(low, next)
}

/** What `updateDialogOrder` sends for a move; undefined when it cannot be made. */
export const dialogPlace = (db: Db, move: Move<"moveDialog">): DialogPlace | undefined => {
  const dialog = dialogForChat(db, move.chatId)
  if (!dialog) return undefined
  if (move.folderId !== undefined) {
    const folder = folderOf(db, move.folderId)
    const order = folder && inFolder(db, dialog, folder, move)
    return order === undefined ? undefined : { destination: { folderId: folder!.id }, order }
  }
  const order = betweenRoots(db, move.pinned, move.after, move.before)
  if (order === undefined) return undefined
  const leaves = dialog.folderId !== undefined && !move.keepsFolder
  if (leaves && !move.pinned) return { pinned: false, destination: "root", order }
  // With `pinned` the server also puts the chat in the sidebar, and out of its folder: for one from the other lane, and one that was not in the list.
  const stays = (dialog.pinned === true) === move.pinned && (move.pinned || dialog.open === true) && dialog.archived !== true && !leaves
  return { ...(stays ? {} : { pinned: move.pinned }), ...(move.pinned ? { pinnedOrder: order } : { order }) }
}

/** `order`, or when something took that since, the next one that is free. */
const unlessTaken = (order: string, taken: readonly string[]): string | undefined =>
  taken.includes(order) ? orderBetween(order, least(taken.filter((other) => other > order))) : order

/** Where a closed chat was; undefined when that is not known. */
export const formerPlace = (db: Db, { chatId, order, pinnedOrder, folderId }: Move<"restoreDialog">): DialogPlace | undefined => {
  const dialog = dialogForChat(db, chatId)
  if (!dialog) return undefined
  const folder = folderId === undefined ? undefined : folderOf(db, folderId)
  if (folder) {
    const free = isOrder(order) ? unlessTaken(order, ordersIn(db, folder, dialog)) : inFolder(db, dialog, folder, { chatId, pinned: false })
    return free === undefined ? undefined : { destination: { folderId: folder.id }, order: free }
  }
  if (isOrder(pinnedOrder)) {
    const free = unlessTaken(pinnedOrder, rootOrders(db, true, dialog))
    return free === undefined ? undefined : { pinned: true, pinnedOrder: free, ...(isOrder(order) ? { order } : {}) }
  }
  const free = isOrder(order) ? unlessTaken(order, rootOrders(db, false, dialog)) : undefined
  return free === undefined ? undefined : { pinned: false, order: free }
}

/** What `updateDialogFolder` sends for a move; undefined when it cannot be made. */
export const folderPlace = (db: Db, move: Move<"moveFolder">): { pinnedOrder?: string | null; order?: string } | undefined => {
  const folder = folderOf(db, move.folderId)
  if (!folder) return undefined
  const [wasPinned, alone] = [folder.pinnedOrder !== undefined, move.after === undefined && move.before === undefined]
  if (alone && !move.pinned) return { pinnedOrder: null }
  const order = alone ? orderBetween(most(rootOrders(db, true, folder)), undefined) : betweenRoots(db, move.pinned, move.after, move.before)
  if (order === undefined) return undefined
  return move.pinned ? { pinnedOrder: order } : { order, ...(wasPinned ? { pinnedOrder: null } : {}) }
}
