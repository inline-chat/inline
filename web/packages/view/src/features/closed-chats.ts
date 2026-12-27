/**
 * Closing and archiving chats, and taking it back (Mac `AppUndoHistory`): the
 * last one with Cmd+Z, an archived one also with the Undo of its toast.
 *
 * An archived chat keeps its pin and its place, so taking that back is only
 * unarchiving it. A closed one loses its place: what was around it is
 * remembered, and it goes back below the nearest of those above it that is
 * still there.
 */

import type { DialogRow, Intent } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { computed, signal, type ReadSignal } from "@inline/reactive"
import type { ActionHandle } from "./intent-outcome"

type ClosedChat = {
  readonly chatId: ChatID
  readonly pinned: boolean
  /** The chats above and below it in its part of the sidebar; undefined when that was not on screen. */
  readonly place: { readonly above: readonly ChatID[]; readonly below: readonly ChatID[] } | undefined
}

/** `sent`: once it shows here. Until then there is nothing to take back. */
type Entry = { readonly sent: PromiseLike<unknown> } & ({ readonly closed: readonly ClosedChat[] } | { readonly archived: ChatID })

export type ClosedChatsOptions = {
  /** Send an intent; a refusal is shown as "Couldn't <what>". */
  readonly send: (intent: Intent, what: string) => ActionHandle
  /** Send an intent whose refusal is not shown. */
  readonly try: (intent: Intent) => PromiseLike<{ readonly status: string }>
  readonly dialog: (chatId: ChatID) => DialogRow | undefined
  /** The pinned chats, or the other open ones, in the sidebar's order; undefined while it lists something else. */
  readonly lane?: (pinned: boolean) => readonly ChatID[] | undefined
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
    const { dialog, lane, send } = this.#options
    const lanes = { pinned: lane?.(true), open: lane?.(false) }
    const closed = chatIds.map((chatId): ClosedChat => {
      const pinned = dialog(chatId)?.pinned === true
      const list = pinned ? lanes.pinned : lanes.open
      const at = list?.indexOf(chatId) ?? -1
      return { chatId, pinned, place: at < 0 ? undefined : { above: list!.slice(0, at), below: list!.slice(at + 1) } }
    })
    if (closed.length === 0) return
    const sent = closed.flatMap(({ chatId, pinned }) => [
      ...(pinned ? [send({ kind: "setDialogPinned", chatId, pinned: false }, "unpin the chat")] : []),
      send({ kind: "setDialogOpen", chatId, open: false }, "close the chat"),
    ])
    this.#remember({ closed, sent: Promise.all(sent) })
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

  /** Below the nearest one that was above it, and above what comes after that one now. */
  #gap({ above, below }: NonNullable<ClosedChat["place"]>, pinned: boolean): { after?: ChatID | undefined; before?: ChatID | undefined } {
    const { dialog, lane } = this.#options
    const listed = lane?.(pinned)
    if (listed) {
      const after = above.findLast((id) => listed.includes(id))
      return { after, before: listed[after === undefined ? 0 : listed.indexOf(after) + 1] }
    }
    // Another list shows: by the orders of those that were around it.
    const orderOf = (id: ChatID) => {
      const row = dialog(id)
      return row && (row.pinned === true) === pinned && (pinned || row.open) ? (pinned ? row.pinnedOrder : row.order) : undefined
    }
    const after = above.findLast((id) => orderOf(id) !== undefined)
    const from = after === undefined ? "" : orderOf(after)!
    const next = [...above, ...below].filter((id) => (orderOf(id) ?? "") > from)
    return { after, before: next.sort((left, right) => (orderOf(left)! < orderOf(right)! ? -1 : 1))[0] }
  }

  async #takeBack(entry: Entry): Promise<void> {
    const { dialog, send } = this.#options
    await entry.sent
    if ("archived" in entry) {
      if (dialog(entry.archived)?.archived) void send({ kind: "setDialogArchived", chatId: entry.archived, archived: false }, "unarchive the chat")
      return
    }
    for (const { chatId, pinned, place } of entry.closed) {
      const row = dialog(chatId)
      // Opened again since: it is where the person put it.
      if (!row || row.open || row.pinned) continue
      if (place) {
        const { after, before } = this.#gap(place, pinned)
        const moved = await this.#options.try({
          kind: "moveDialog", chatId, pinned, ...(after === undefined ? {} : { after }), ...(before === undefined ? {} : { before }),
        })
        if (moved.status === "accepted") continue
      }
      // No such place any more, or not known: at the top, as a chat that is opened.
      void send(pinned ? { kind: "setDialogPinned", chatId, pinned: true } : { kind: "setDialogOpen", chatId, open: true }, "reopen the chat")
    }
  }
}
