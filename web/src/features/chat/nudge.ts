/**
 * Nudge and Urgent Nudge in a direct chat with a person (Mac `NudgeButton`,
 * `NudgeMenu`): a message that asks for attention, sent as every other one.
 * An Urgent Nudge is asked about first, since it sounds even when muted.
 */

import { signal, type ReadSignal } from "@inline/reactive"
import type { ChatRow, UserRow } from "@inline/core-protocol"
import { actionNotice, type ChatModel } from "@inline/view/features"
import type { ContentToast } from "./chat-content"
import { noticeToast } from "./content-handlers"
import type { ConfirmRequest } from "./message-actions"

const NUDGE = "👋"
const URGENT_NUDGE = "🚨"

/** How long a press on the button asks for an Urgent Nudge, and how far it may move. */
export const NUDGE_HOLD = { ms: 1_200, movement: 44 } as const

/** In a direct chat, never with a bot. Someone this device has no row of yet counts as a person. */
export const offersNudge = (chat: ChatRow | undefined, peer: UserRow | undefined): boolean =>
  chat?.peerUserId !== undefined && peer?.bot !== true

export type NudgeOptions = {
  readonly chat: Pick<ChatModel, "send">
  readonly ask: (request: ConfirmRequest) => void
  readonly toast: (toast: ContentToast) => void
}

/** A chat's nudges, one at a time. */
export class Nudge {
  readonly #sending = signal(false)
  readonly sending: ReadSignal<boolean> = this.#sending
  readonly #options: NudgeOptions

  constructor(options: NudgeOptions) {
    this.#options = options
  }

  send(): void {
    void this.#send(NUDGE)
  }

  askUrgent(): void {
    this.#options.ask({
      title: "Send an Urgent Nudge?",
      description:
        "Urgent Nudge asks Inline to notify them immediately with sound, even when Inline is muted. iOS or macOS settings can still limit delivery.",
      detail: "Available after both of you have sent a message in this chat.",
      confirmLabel: "Send Urgent Nudge",
      run: () => void this.#send(URGENT_NUDGE),
    })
  }

  async #send(text: string): Promise<void> {
    if (this.#sending.peek()) return
    this.#sending.set(true)
    try {
      const result = await this.#options.chat.send(text, undefined, undefined, { nudge: true })
      if (result.status === "rejected") this.#options.toast(noticeToast(actionNotice("send the nudge", result.reason)))
    } finally {
      this.#sending.set(false)
    }
  }
}
