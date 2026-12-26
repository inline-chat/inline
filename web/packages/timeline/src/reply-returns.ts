/**
 * The replies the reader jumped from, newest last: the scroll button goes
 * back to them before it goes to the newest messages. The Mac's rules
 * (`InlineKit/ReplyReturns.swift`).
 */

import type { MessageID } from "@inline/ids"
import { compareMessageIds } from "./policy"

const LIMIT = 32

type Entry = {
  readonly messageId: MessageID
  /** The reader has been above it, so passing it again means they are back. */
  leftScreen: boolean
}

export class ReplyReturns {
  #entries: Entry[] = []

  get isEmpty(): boolean {
    return this.#entries.length === 0
  }

  /** A reply was clicked and the list goes to the message it quotes, an older one. */
  jumped(from: MessageID, to: MessageID): void {
    if (compareMessageIds(from, to) <= 0) return
    this.#entries = [...this.#entries.filter((entry) => entry.messageId !== from), { messageId: from, leftScreen: false }].slice(-LIMIT)
  }

  /** The list moved. Replies the reader has scrolled back down to, or on from without having left them, are done with. */
  scrolled(visible: readonly MessageID[]): void {
    const newestVisible = visible.at(-1)
    if (newestVisible === undefined) return
    this.#entries = this.#entries.filter((entry) => {
      const above = compareMessageIds(newestVisible, entry.messageId) < 0
      if (above) entry.leftScreen = true
      return above || (!entry.leftScreen && visible.includes(entry.messageId))
    })
  }

  /** Where to go back to now, if anywhere. A jump that left its reply on screen has nothing to go back to. */
  next(visible: readonly MessageID[]): MessageID | undefined {
    for (let last = this.#entries.pop(); last; last = this.#entries.pop()) {
      if (!visible.includes(last.messageId)) return last.messageId
    }
    return undefined
  }

  clear(): void {
    this.#entries = []
  }
}
