/**
 * Find in chat for one open chat in a pane (`web/src/features/find/README.md`,
 * "Mounting in the chat pane"). Framework-free.
 *
 * - One per chat shown in a pane: the pane creates it with the chat and
 *   disposes it when the pane switches chats or closes (the Mac closes find
 *   on a switch). Disposing disposes the model, which cancels what is in
 *   flight and never restores focus.
 * - `jump` (a step, Enter, a preview chosen) puts the match's ranges on the
 *   row through `highlights` (`FindHighlights`, read by the message rows'
 *   `highlightRangesFor`) and asks the timeline to bring the message into
 *   view with a flash. Closing clears the highlight.
 * - Focus: `open()` remembers where focus was; `close()` returns it there,
 *   or to the composer when that element is gone (the Mac's rule).
 */

import { receivedMessageRowId, type MessageRow } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal, type Clock, type ReadSignal, type StoreClient } from "@inline/reactive"
import type { FindCommandTarget } from "../find/commands"
import { FindInChatModel, type FindJump } from "../find/find-model"
import { coreFindSource, coreServerFindSource } from "../find/find-source"
import { FindHighlights, normalizeRanges } from "../message/find"

export type ChatFindOptions = {
  readonly chatId: ChatID
  readonly client: Pick<StoreClient, "subscribe">
  readonly clock: Pick<Clock, "setTimeout" | "clearTimeout">
  /** Bring a message into view and flash it (`timeline.jumpToMessage(id, { highlight: true })`). */
  readonly jumpTo: (messageId: MessageID) => void
  /** The message's row, for its text length (ranges are clipped to it). */
  readonly peekMessage: (messageId: MessageID) => MessageRow | undefined
  /** Remember focus on open; the returned function restores it on close. */
  readonly captureFocus?: () => (() => void) | undefined
}

export class ChatFind implements FindCommandTarget {
  readonly chatId: ChatID
  /** The persistent highlight of the active match, for the rows (`MessageRowContext.highlightRangesFor`). */
  readonly highlights = new FindHighlights()
  readonly model: FindInChatModel
  /** The active match (message and ranges), for tests and diagnostics; cleared on close. */
  readonly active: ReadSignal<{ readonly messageId: MessageID; readonly ranges: FindJump["ranges"] } | undefined>

  readonly isOpen: ReadSignal<boolean>
  readonly fieldFocused: ReadSignal<boolean>
  readonly canGoOlder: ReadSignal<boolean>
  readonly canGoNewer: ReadSignal<boolean>

  readonly #options: ChatFindOptions
  readonly #active = signal<{ readonly messageId: MessageID; readonly ranges: FindJump["ranges"] } | undefined>(undefined)
  #disposed = false

  constructor(options: ChatFindOptions) {
    this.#options = options
    this.chatId = options.chatId
    this.active = { get: () => this.#active.get(), peek: () => this.#active.peek() }
    this.model = new FindInChatModel({
      chatId: options.chatId,
      source: coreFindSource(options.client),
      server: coreServerFindSource(options.client),
      clock: options.clock,
      jump: (target) => this.#jump(target),
      ...(options.captureFocus ? { captureFocus: options.captureFocus } : {}),
      onClose: () => this.#clear(),
    })
    this.isOpen = this.model.isOpen
    this.fieldFocused = this.model.fieldFocused
    this.canGoOlder = this.model.canGoOlder
    this.canGoNewer = this.model.canGoNewer
  }

  /** Mod+F: open the bar, or focus its field when open. */
  open(options: { readonly seed?: string } = {}): void {
    this.model.open(options)
  }

  next(): void {
    this.model.next()
  }

  previous(): void {
    this.model.previous()
  }

  close(): void {
    this.model.close()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.model.dispose()
    this.#clear()
  }

  #jump(target: FindJump): void {
    if (this.#disposed || target.chatId !== this.chatId) return
    const row = this.#options.peekMessage(target.messageId)
    const ranges = normalizeRanges(target.ranges, row?.text.length ?? 0)
    this.highlights.showRow(row?.id ?? receivedMessageRowId(this.chatId, target.messageId), ranges)
    this.#active.set({ messageId: target.messageId, ranges: target.ranges })
    this.#options.jumpTo(target.messageId)
  }

  #clear(): void {
    this.highlights.clear()
    if (this.#active.peek() !== undefined) this.#active.set(undefined)
  }
}
