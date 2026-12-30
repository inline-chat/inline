/**
 * Closing and archiving chats, and taking it back (Mac `AppUndoHistory`): the
 * last one with Cmd+Z, an archived one also with the Undo of its toast.
 *
 * An archived chat keeps its pin and its place, so taking that back is only
 * unarchiving it. A closed one loses its place: its order is remembered, and
 * the core puts it back there (`restoreDialog`). A folder closed with its
 * chats is made again.
 */

import type { DialogRow, FolderRow, Intent } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { computed, signal, type ReadSignal } from "@inline/reactive"
import type { ActionHandle } from "./intent-outcome"

type ClosedChat = Omit<Extract<Intent, { kind: "restoreDialog" }>, "kind">
type ClosedFolder = { readonly folder: FolderRow; readonly chatIds: readonly ChatID[] }

/** `sent`: once it shows here. Until then there is nothing to take back. */
type Entry = { readonly sent: PromiseLike<unknown> } & ({ readonly closed: readonly ClosedChat[] } | { readonly archived: ChatID } | ClosedFolder)

export type ClosedChatsOptions = {
  /** Send an intent; a refusal is shown as "Couldn't <what>". */
  readonly send: (intent: Intent, what: string) => ActionHandle
  readonly dialog: (chatId: ChatID) => DialogRow | undefined
}

/** As many as the Mac keeps. */
const LIMIT = 50

export class ClosedChats {
  readonly canUndo: ReadSignal<boolean>
  readonly #options: ClosedChatsOptions
  readonly #entries = signal<readonly Entry[]>([])
  /** One at a time: where a chat goes depends on the one before. */
  #undoing: Promise<void> = Promise.resolve()

  constructor(options: ClosedChatsOptions) {
    this.#options = options
    this.canUndo = computed(() => this.#entries.get().length > 0)
  }

  /** Close chats, taken back together. A pinned one is unpinned: pinned, it would stay in the sidebar. */
  close(chatIds: readonly ChatID[]): void {
    const { dialog, send } = this.#options
    const sent: ActionHandle[] = []
    const closed = chatIds.map((chatId): ClosedChat => {
      const { pinned, order, pinnedOrder, folderId } = dialog(chatId) ?? {}
      if (pinned) sent.push(send({ kind: "setDialogPinned", chatId, pinned: false }, "unpin the chat"))
      sent.push(send({ kind: "setDialogOpen", chatId, open: false }, "close the chat"))
      return { chatId, ...(order ? { order } : {}), ...(pinned && pinnedOrder ? { pinnedOrder } : {}), ...(folderId ? { folderId } : {}) }
    })
    if (closed.length === 0) return
    this.#remember({ closed, sent: Promise.all(sent) })
  }

  /** Take a folder away and close the chats in it. */
  closeFolder(folder: FolderRow, chatIds: readonly ChatID[]): void {
    const sent = this.#options.send({ kind: "deleteFolder", folderId: folder.id, closeChats: true }, "close the folder")
    const entry: Entry = { folder, chatIds, sent }
    this.#remember(entry)
    void sent.then((first) => first.status !== "accepted" && this.#forget(entry))
  }

  /** Archive a chat. `onArchived` gets what takes it back, once it is archived here. */
  archive(chatId: ChatID, onArchived?: (undo: () => void) => void): void {
    this.archiving(chatId, this.#options.send({ kind: "setDialogArchived", chatId, archived: true }, "archive the chat"), onArchived)
  }

  /** A chat is being archived with an intent of the caller's own. */
  archiving(chatId: ChatID, sent: ActionHandle, onArchived?: (undo: () => void) => void): void {
    const entry: Entry = { archived: chatId, sent }
    this.#remember(entry)
    void sent.then((first) => {
      if (first.status === "accepted") onArchived?.(() => void this.#undo(entry))
      else this.#forget(entry)
    })
  }

  /** Take back the last one. */
  undo(): Promise<void> {
    const entry = this.#entries.peek().at(-1)
    return entry ? this.#undo(entry) : Promise.resolve()
  }

  #remember(entry: Entry): void {
    this.#entries.update((entries) => [...entries, entry].slice(-LIMIT))
  }

  /** False when it was taken back before. */
  #forget(entry: Entry): boolean {
    const before = this.#entries.peek()
    this.#entries.set(before.filter((candidate) => candidate !== entry))
    return this.#entries.peek().length < before.length
  }

  #undo(entry: Entry): Promise<void> {
    if (this.#forget(entry)) this.#undoing = this.#undoing.then(() => this.#takeBack(entry))
    return this.#undoing
  }

  async #takeBack(entry: Entry): Promise<void> {
    const { dialog, send } = this.#options
    await entry.sent
    if ("archived" in entry) {
      if (dialog(entry.archived)?.archived) void send({ kind: "setDialogArchived", chatId: entry.archived, archived: false }, "unarchive the chat")
      return
    }
    // One opened again since is where the person put it.
    const isClosed = (chatId: ChatID) => {
      const row = dialog(chatId)
      return row !== undefined && !row.open && !row.pinned
    }
    if ("folder" in entry) {
      const { title, emoji, order, pinnedOrder } = entry.folder
      const place = { order, ...(pinnedOrder ? { pinnedOrder } : {}) }
      const chatIds = entry.chatIds.filter(isClosed)
      const made = await send({ kind: "createFolder", chatIds, ...(title ? { title } : {}), ...(emoji ? { emoji } : {}), place }, "reopen the folder")
      // Not without a connection: it can be tried again.
      if (made.status === "rejected" && made.retryable) this.#remember(entry)
      return
    }
    for (const closed of entry.closed) if (isClosed(closed.chatId)) void send({ kind: "restoreDialog", ...closed }, "reopen the chat")
  }
}
