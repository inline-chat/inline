/**
 * Sidebar membership and order, following the Mac app
 * (apple/InlineMac/Features/Sidebar/SidebarViewModel.swift and
 * InlineKit HomeList/ChatListDatabaseQuery.swift):
 *
 * - Hidden dialogs (`chatListHidden`) never show.
 * - `inbox`: not archived, and open or pinned. `all`: not archived.
 *   `archived`: archived only.
 * - With a space, the dialog's space (or its chat's) must match. Without one,
 *   every dialog shows (the Mac's "include space chats in home").
 * - Pinned first, ordered by `pinnedOrder` (present before absent, then
 *   lexical). Then `inbox` orders by `order` the same way (the Mac's default
 *   "opened order"), and `all` and `archived` by last activity, newest first.
 * - A chat being opened has no order from the server yet (`~local:…`): it
 *   stands on top of the open ones, where the server puts it.
 * - Every tie falls back to dialog ID, descending.
 *
 * The inbox is a tree (`sidebarTree`), after the Mac's
 * `SidebarCollectionProjection`; `all` and `archived` are flat.
 */
import { rowKey, type RowKey } from "@inline/core-protocol"
import { compareInlineIds, type ChatID, type SpaceID } from "@inline/ids"
import type { Chat, Dialog, DialogFolder } from "../database/models"

export type SidebarMode = "inbox" | "all" | "archived"

export type SidebarEntry = {
  dialog: Dialog
  chat: Chat | undefined
  /** Seconds since the epoch; 0 when unknown. */
  activity: number
}

export const sidebarIncludes = (
  entry: SidebarEntry,
  mode: SidebarMode,
  spaceId: SpaceID | undefined,
): boolean => {
  const { dialog, chat } = entry
  if (dialog.chatListHidden === true) return false
  if (spaceId != null && (dialog.spaceId ?? chat?.spaceId) !== spaceId) return false
  switch (mode) {
    case "inbox":
      return dialog.archived !== true && (dialog.open === true || dialog.pinned === true)
    case "all":
      return dialog.archived !== true
    case "archived":
      return dialog.archived === true
  }
}

const stableOrder = (left: SidebarEntry, right: SidebarEntry) =>
  compareInlineIds(right.dialog.id, left.dialog.id)

/** Present before absent; then lexical; then stable. */
const byOrderKey = (
  left: string | undefined,
  right: string | undefined,
  tie: () => number,
): number => {
  if (left != null && right != null) {
    if (left !== right) return left < right ? -1 : 1
    return tie()
  }
  if (left != null) return -1
  if (right != null) return 1
  return tie()
}

const isOpening = (order: string | undefined) => order?.startsWith("~local:") === true

export const compareSidebarEntries =
  (mode: SidebarMode) =>
  (left: SidebarEntry, right: SidebarEntry): number => {
    const leftPinned = left.dialog.pinned === true
    const rightPinned = right.dialog.pinned === true
    if (leftPinned !== rightPinned) return leftPinned ? -1 : 1
    const tie = () => stableOrder(left, right)
    if (leftPinned) {
      return byOrderKey(left.dialog.pinnedOrder, right.dialog.pinnedOrder, tie)
    }
    if (mode === "inbox") {
      const leftOpening = isOpening(left.dialog.order)
      if (leftOpening !== isOpening(right.dialog.order)) return leftOpening ? -1 : 1
      if (leftOpening) return tie()
      return byOrderKey(left.dialog.order, right.dialog.order, tie)
    }
    if (left.activity !== right.activity) return right.activity - left.activity
    return tie()
  }

export const sortSidebar = (
  entries: SidebarEntry[],
  mode: SidebarMode,
  spaceId: SpaceID | undefined,
): SidebarEntry[] =>
  entries
    .filter((entry) => sidebarIncludes(entry, mode, spaceId))
    .sort(compareSidebarEntries(mode))

/** A row of the inbox, below the one it is under. */
export type SidebarNode = { readonly key: RowKey; readonly parent?: RowKey } & (
  | { readonly entry: SidebarEntry }
  | { readonly folder: DialogFolder }
)

/**
 * The inbox as it shows, each row followed by what is under it: a chat in its
 * folder, else a reply thread under the chat it is in, when that is listed too
 * and pinned or not as the thread is, or pinned. What is under a row keeps the
 * order it has in the list, but for a pinned chat in a folder: its place there
 * is its `order`, as it is for the server. The folders stand among the other rows, by the same
 * orders. `entries`: `sortSidebar`'s inbox. Without `folders` (a space lists
 * none) their chats stand by themselves.
 */
export const sidebarTree = (entries: readonly SidebarEntry[], folders: readonly DialogFolder[]): SidebarNode[] => {
  const folderKeys = new Map(folders.map((folder) => [folder.id as string, rowKey("folder", folder.id)]))
  const byChat = new Map<ChatID, SidebarEntry>(entries.map((entry) => [entry.dialog.chatId, entry]))
  const keyOf = (entry: SidebarEntry) => rowKey("dialog", entry.dialog.id)
  const folderOf = (entry: SidebarEntry) => (entry.dialog.folderId === undefined ? undefined : folderKeys.get(entry.dialog.folderId))
  const chatAbove = (entry: SidebarEntry) => {
    const parentId = entry.chat?.parentChatId
    const parent = parentId == null || folderOf(entry) ? undefined : byChat.get(parentId)
    return parent && (parent.dialog.pinned === true || entry.dialog.pinned !== true) ? parent : undefined
  }
  /** Threads that are in each other, which no server makes, stand by themselves. */
  const inItself = (entry: SidebarEntry) => {
    const seen = new Set([entry])
    for (let above = chatAbove(entry); above; above = chatAbove(above)) {
      if (seen.has(above)) return above === entry
      seen.add(above)
    }
    return false
  }

  const roots: (SidebarNode & { readonly place: Place })[] = folders.map((folder) => ({
    key: rowKey("folder", folder.id),
    folder,
    place: { pinned: folder.pinnedOrder != null, order: folder.pinnedOrder ?? folder.order },
  }))
  const under = new Map<RowKey, SidebarNode[]>()
  for (const entry of entries) {
    const above = chatAbove(entry)
    const parent = folderOf(entry) ?? (above && !inItself(entry) ? keyOf(above) : undefined)
    if (parent === undefined) {
      const { pinned, pinnedOrder, order } = entry.dialog
      roots.push({ key: keyOf(entry), entry, place: { pinned: pinned === true, order: pinned === true ? pinnedOrder : order } })
      continue
    }
    const siblings = under.get(parent)
    const node = { key: keyOf(entry), parent, entry }
    if (siblings) siblings.push(node)
    else under.set(parent, [node])
  }

  for (const key of folderKeys.values()) {
    // A stable sort: only a pinned one moves.
    under.get(key)?.sort((left, right) => ("entry" in left && "entry" in right ? comparePlaces(inFolder(left.entry), inFolder(right.entry)) : 0))
  }

  const tree: SidebarNode[] = []
  const add = (node: SidebarNode) => {
    tree.push(node)
    under.get(node.key)?.forEach(add)
  }
  // A stable sort: chats keep the order they came in.
  roots.sort((left, right) => comparePlaces(left.place, right.place)).forEach(({ place: _, ...node }) => add(node))
  return tree
}

/** Where a row that is under no other stands. */
type Place = { readonly pinned: boolean; readonly order: string | undefined }

const inFolder = ({ dialog }: SidebarEntry): Place => ({ pinned: false, order: dialog.order })

const comparePlaces = (left: Place, right: Place): number => {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1
  const opening = !left.pinned && isOpening(left.order)
  if (!left.pinned && opening !== isOpening(right.order)) return opening ? -1 : 1
  return opening ? 0 : byOrderKey(left.order, right.order, () => 0)
}
