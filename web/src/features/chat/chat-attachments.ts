/**
 * Attachments for the chat panes of a session.
 * Framework-free.
 *
 * `SessionAttachments` (one per session) holds the session's
 * `AttachmentDrafts` (attachments per chat, which outlive a composer).
 * Optimistic rows go to the end of the chat's window in the same frame when
 * the window is at the latest message (`placeRows`, from the chat models the
 * panes register). The core keeps the files beside the draft, so they
 * survive a reload; one it has not taken yet is unsaved work (`unsaved`,
 * through the shell's hook). A reply
 * thread that turned out to be another chat, or none, gives its files to
 * the one the pane goes to (`move`). `dispose()` on sign-out.
 */

import type { MessageRow } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import type { Dispose, ReadSignal } from "@inline/reactive"
import { createAttachmentDrafts, type AttachmentDrafts, type AttachmentsClient, type ComposerAttachments } from "../composer/attachments"

/** A chat's window, for placing optimistic rows (`ChatModel` fits). */
export type AttachmentWindow = {
  readonly windowSub: number
  readonly window: ReadSignal<{ readonly atLatest: boolean }>
}

/** Stands for the thread that is not made yet. It never leaves this device, where the files are kept under it: each send of them names their chat (`to`). */
const NEW_THREAD = "new-thread" as ChatID

export class SessionAttachments {
  readonly #drafts: AttachmentDrafts
  readonly #windows = new Map<ChatID, AttachmentWindow[]>()

  constructor(options: { readonly client: AttachmentsClient; readonly userId: UserID }) {
    this.#drafts = createAttachmentDrafts({ ...options, placeRows: (row) => this.#place(row) })
  }

  /** Whether some file is not kept yet: a reload would drop it. */
  get unsaved(): boolean {
    return this.#drafts.unsaved
  }

  /** The chat's attachments: the same object for the session, never disposed by a composer. */
  forChat(chatId: ChatID): ComposerAttachments {
    return this.#drafts.forChat(chatId)
  }

  /** The files waiting on New Thread. */
  forNewThread(): ComposerAttachments {
    return this.#drafts.forChat(NEW_THREAD)
  }

  /** The files waiting in one chat go to another. */
  move(from: ChatID, to: ChatID): void {
    this.#drafts.move(from, to)
  }

  /** A pane shows this chat's window: optimistic media rows join its end. */
  registerWindow(chatId: ChatID, window: AttachmentWindow): Dispose {
    const list = this.#windows.get(chatId) ?? []
    list.push(window)
    this.#windows.set(chatId, list)
    return () => {
      const current = this.#windows.get(chatId)
      const index = current?.indexOf(window) ?? -1
      if (index >= 0) current?.splice(index, 1)
      if (current?.length === 0) this.#windows.delete(chatId)
    }
  }

  dispose(): void {
    this.#drafts.dispose()
    this.#windows.clear()
  }

  #place(row: MessageRow): { row: MessageRow; appendTo?: readonly number[] } {
    const window = this.#windows.get(row.chatId)?.at(-1)
    return window && window.window.peek().atLatest ? { row, appendTo: [window.windowSub] } : { row }
  }
}
