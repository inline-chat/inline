import {
  DeleteDialogFolderDisposition,
  RpcError_Code,
  type DialogFolder,
  type RpcCall,
  type UpdateDialogFolder,
} from "@inline-chat/protocol/core"
import { orderBetween } from "../host/dialog-place"
import { badRequest, fail } from "./demo-answers"
import type { DemoDialogOverrides } from "./demo-persisted-state"
import type { DemoServerModel } from "./demo-server-model"
import type { RpcOutcome } from "./server-model"
import { inputPeerChatId } from "./server-model/protocol"

/**
 * The account's sidebar folders: made, renamed, moved, taken away, and chats
 * put into and out of them. The rules are those of
 * `server/src/functions/messages.dialogFolders.ts`; the server's own titles
 * for folders made without one are left out.
 */

export type DemoFolder = { id: bigint; title?: string; emoji?: string; order: string; pinnedOrder?: string }
export type DemoPersistedFolder = Omit<DemoFolder, "id"> & { id: string }

const MAX_TITLE = 80
const MAX_CHATS = 100

export class DemoFolderCalls {
  private readonly folders = new Map<bigint, DemoFolder>()
  private changed = false

  constructor(
    private readonly model: DemoServerModel,
    seeded: readonly DemoFolder[],
  ) {
    for (const folder of seeded) this.folders.set(folder.id, folder)
  }

  encode = (): DialogFolder[] => Array.from(this.folders.values(), (folder) => ({ ...folder }))

  persisted = (): DemoPersistedFolder[] | undefined =>
    this.changed ? Array.from(this.folders.values(), (folder) => ({ ...folder, id: String(folder.id) })) : undefined

  restore(folders: readonly DemoPersistedFolder[]) {
    this.changed = true
    this.folders.clear()
    for (const folder of folders) this.folders.set(BigInt(folder.id), { ...folder, id: BigInt(folder.id) })
  }

  answer(sessionId: number, input: RpcCall["input"]): RpcOutcome | undefined {
    switch (input.oneofKind) {
      case "createDialogFolder": {
        const { title, peers, order, pinnedOrder } = input.createDialogFolder
        const name = title === undefined ? undefined : this.title(title)
        const chatIds = Array.from(new Set(peers.flatMap((peer) => inputPeerChatId(peer) ?? [])))
        if (name === null || peers.length > MAX_CHATS) return badRequest("folder")
        if ((chatIds.length === 0) !== (peers.length === 0) || chatIds.some((id) => !this.model.has(id))) return fail(RpcError_Code.PEER_ID_INVALID, "peer")
        const folder: DemoFolder = {
          id: Array.from(this.folders.keys()).reduce((top, id) => (id > top ? id : top), 0n) + 1n,
          ...(name ? { title: name } : {}),
          order: order ?? orderBetween(undefined, this.positions(chatIds)[0])!,
          ...(pinnedOrder ? { pinnedOrder } : {}),
        }
        this.folders.set(folder.id, folder)
        const places = this.ordersAfter(folder.order, chatIds, chatIds.length)
        chatIds.forEach((id, index) =>
          this.model.setDialog(id, { folderId: String(folder.id), order: places[index]!, open: true, archived: false, pinned: false, hidden: false }),
        )
        const dialogs = this.tell({ oneofKind: "folder", folder: { ...folder } }, chatIds, sessionId)
        return { result: { oneofKind: "createDialogFolder", createDialogFolder: { folder: { ...folder }, dialogs } } }
      }
      case "updateDialogFolder": {
        const { folderId, titleUpdate, emojiUpdate, pinnedOrderUpdate, order } = input.updateDialogFolder
        const folder = this.folders.get(folderId)
        const title = titleUpdate.oneofKind === "title" ? this.title(titleUpdate.title) : undefined
        if (!folder || title === null) return badRequest("folder")
        const next: DemoFolder = { ...folder, ...(title ? { title } : {}) }
        if (titleUpdate.oneofKind === "clearTitle") delete next.title
        if (emojiUpdate.oneofKind === "emoji") next.emoji = emojiUpdate.emoji
        if (emojiUpdate.oneofKind === "clearEmoji") delete next.emoji
        if (pinnedOrderUpdate.oneofKind === "pinnedOrder") next.pinnedOrder = pinnedOrderUpdate.pinnedOrder
        if (pinnedOrderUpdate.oneofKind === "clearPinnedOrder") delete next.pinnedOrder
        const children = this.model.chatsInFolder(folderId)
        const moved = order !== undefined && order !== folder.order
        if (moved) {
          next.order = order
          const places = this.ordersAfter(order, children, children.length, folderId)
          children.forEach((id, index) => this.model.setDialog(id, { order: places[index]! }))
        }
        this.folders.set(folderId, next)
        const dialogs = this.tell({ oneofKind: "folder", folder: { ...next } }, order === undefined ? [] : children, sessionId)
        return { result: { oneofKind: "updateDialogFolder", updateDialogFolder: { folder: { ...next }, dialogs } } }
      }
      case "deleteDialogFolder": {
        const { folderId, disposition } = input.deleteDialogFolder
        const folder = this.folders.get(folderId)
        if (!folder) return badRequest("folder")
        const children = this.model.chatsInFolder(folderId)
        const close = disposition === DeleteDialogFolderDisposition.CLOSE_DIALOGS
        this.folders.delete(folderId)
        let pinnedOrder = folder.pinnedOrder
        for (const id of children) {
          const change: DemoDialogOverrides = { folderId: null }
          if (close) Object.assign(change, { open: false, order: null })
          else if (pinnedOrder) {
            pinnedOrder = orderBetween(pinnedOrder, this.pinnedAfter(pinnedOrder))!
            Object.assign(change, { pinned: true, pinnedOrder })
          }
          this.model.setDialog(id, change)
        }
        const dialogs = this.tell({ oneofKind: "deletedFolderId", deletedFolderId: folderId }, children, sessionId)
        return { result: { oneofKind: "deleteDialogFolder", deleteDialogFolder: { folderId, dialogs } } }
      }
      default:
        return undefined
    }
  }

  /** `updateDialogOrder` with a destination: into a folder, or out of the one a chat is in. False when there is no such folder. */
  place(chatId: bigint, folderId: bigint | undefined, change: DemoDialogOverrides, sessionId: number): boolean {
    const folder = folderId === undefined ? undefined : this.folders.get(folderId)
    if (folderId !== undefined && !folder) return false
    const place: DemoDialogOverrides = { ...change, open: true, archived: false, hidden: false, folderId: folder ? String(folder.id) : null }
    if (folder) {
      const orders = this.model.chatsInFolder(folder.id).flatMap((id) => (id === chatId ? [] : [this.model.dialogOf(id)?.order ?? folder.order]))
      place.order ??= orderBetween(orders.at(-1) ?? folder.order, this.positions([chatId]).find((order) => order > folder.order))!
      // A folder pins no chat; in a pinned one a chat only keeps the pin it has.
      place.pinned = folder.pinnedOrder !== undefined && this.model.dialogOf(chatId)?.pinned === true
    } else place.order ??= this.model.nextOrder()
    this.model.setDialog(chatId, place)
    this.tell({ oneofKind: undefined }, [chatId], sessionId)
    return true
  }

  private title(title: string): string | null {
    const normalized = title.trim().replace(/\s+/g, " ")
    return normalized && Array.from(normalized).length <= MAX_TITLE ? normalized : null
  }

  /** Journal a change, tell the other sessions, and answer with the dialogs in it. */
  private tell(folderChange: UpdateDialogFolder["folderChange"], chatIds: readonly bigint[], sessionId: number) {
    this.changed = true
    const dialogs = chatIds.flatMap((id) => this.model.dialogOf(id) ?? [])
    this.model.push([this.model.record({ oneofKind: "dialogFolder", dialogFolder: { folderChange, dialogs } })], "durable", sessionId)
    this.model.noteChange()
    return dialogs
  }

  /** The orders of what stands outside of any folder, folders too. */
  private positions(without: readonly bigint[], withoutFolder?: bigint): string[] {
    const folders = Array.from(this.folders.values()).flatMap((folder) => (folder.id === withoutFolder ? [] : [folder.order]))
    return [...folders, ...this.model.dialogOrders((dialog, id) => dialog.folderId === undefined && dialog.open === true && !without.includes(id))].sort()
  }

  private ordersAfter(order: string, without: readonly bigint[], count: number, folderId?: bigint): string[] {
    const next = this.positions(without, folderId).find((position) => position > order)
    const orders: string[] = []
    for (let last = order; orders.length < count; orders.push(last)) last = orderBetween(last, next)!
    return orders
  }

  private pinnedAfter(order: string): string | undefined {
    const folders = Array.from(this.folders.values()).flatMap(({ pinnedOrder }) => pinnedOrder ?? [])
    return [...folders, ...this.model.dialogOrders((dialog) => dialog.pinned === true, "pinnedOrder")].sort().find((position) => position > order)
  }
}
