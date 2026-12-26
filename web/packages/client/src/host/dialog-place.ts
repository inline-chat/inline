/**
 * Where a chat put somewhere else in the sidebar goes: one new order string
 * between those of its neighbors ("fractional indexes", as the server and the
 * Mac make them), so one call moves one chat and no other changes. Beside an
 * order that is missing, not the server's (`~local:…`, a change on its way) or
 * out of turn there is no such place, and the move is refused, as on the Mac.
 */
import type { ChatID } from "@inline/ids"
import type { Db } from "../database"
import type { Dialog } from "../database/models"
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

export type DialogMove = {
  readonly chatId: ChatID
  /** Among the pinned chats, or the others. */
  readonly pinned: boolean
  /** The chat above and the chat below the new place; left out at an end. */
  readonly after?: ChatID
  readonly before?: ChatID
}

/** What `updateDialogOrder` sends for a move; undefined when it cannot be made. */
export const dialogPlace = (
  db: Db,
  move: DialogMove,
): { pinned?: boolean; order: string } | { pinned?: boolean; pinnedOrder: string } | undefined => {
  const dialog = dialogForChat(db, move.chatId)
  if (!dialog) return undefined
  const orderOf = (neighbor: Dialog | undefined) =>
    neighbor && (neighbor.pinned === true) === move.pinned ? (move.pinned ? neighbor.pinnedOrder : neighbor.order) : undefined
  const after = move.after === undefined ? undefined : orderOf(dialogForChat(db, move.after))
  const before = move.before === undefined ? undefined : orderOf(dialogForChat(db, move.before))
  if ((move.after !== undefined && after === undefined) || (move.before !== undefined && before === undefined)) return undefined
  const order = orderBetween(after, before)
  if (order === undefined) return undefined
  // With `pinned` the server also puts the chat in the sidebar: for one from the other lane, and one that was not in the list.
  const stays = (dialog.pinned === true) === move.pinned && (move.pinned || dialog.open === true) && dialog.archived !== true
  return { ...(stays ? {} : { pinned: move.pinned }), ...(move.pinned ? { pinnedOrder: order } : { order }) }
}
