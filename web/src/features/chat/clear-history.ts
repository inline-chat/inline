/**
 * "Delete History…" from the chat's More menu (Mac `ClearChatHistorySheet`):
 * delete a chat's messages for everyone, all of them or those older than the
 * last 7, 30 or 90 days (or a number of days), optionally with the reply
 * threads of the deleted messages. Delete asks once more, in the Mac's words,
 * before it sends.
 *
 * Who may: either person in a direct chat; in a thread, its creator or the
 * space's admins (the server's rule, `ensureCanClearHistory`).
 *
 * Framework-free; `ClearHistoryDialog.tsx` draws it.
 */

import type { ChatRow, MemberRow } from "@inline/core-protocol"
import type { ChatID, UserID } from "@inline/ids"
import { computed, signal, type ReadSignal } from "@inline/reactive"
import type { AccountSession } from "@inline/view/features"
import { ActionForm } from "../account-panes/form-model"

export type HistoryRange = "90" | "7" | "30" | "all" | "custom"

/** The Mac's choices, in its order. */
export const HISTORY_RANGES: readonly { readonly range: HistoryRange; readonly label: string }[] = [
  { range: "90", label: "Keep last 90 days" },
  { range: "7", label: "Keep last 7 days" },
  { range: "30", label: "Keep last 30 days" },
  { range: "all", label: "Delete all history" },
  { range: "custom", label: "Custom" },
]

export const MAX_KEEP_DAYS = 36_500

/** Whether the viewer may delete the chat's history for everyone. `member` is the viewer's row in the chat's space. */
export const canClearHistory = (chat: ChatRow | undefined, viewerId: UserID, member: MemberRow | undefined): boolean => {
  if (!chat || chat.parentChatId !== undefined) return false
  if (chat.peerUserId !== undefined) return true
  if (chat.createdBy === viewerId) return true
  return member !== undefined && member.spaceId === chat.spaceId && (member.role === "owner" || member.role === "admin")
}

export class ClearHistoryForm {
  readonly #form: ActionForm
  readonly #chatId: ChatID
  readonly #range = signal<HistoryRange>("90")
  readonly #customDays = signal(90)
  readonly #deleteReplyThreads = signal(false)
  readonly #confirming = signal(false)
  readonly range: ReadSignal<HistoryRange> = this.#range
  readonly customDays: ReadSignal<number> = this.#customDays
  readonly deleteReplyThreads: ReadSignal<boolean> = this.#deleteReplyThreads
  /** Delete was pressed once: the next press sends. */
  readonly confirming: ReadSignal<boolean> = this.#confirming
  /** 0 deletes everything. */
  readonly keepLastDays: ReadSignal<number>
  /** The Mac's confirmation text. */
  readonly confirmation: ReadSignal<string>

  constructor(session: AccountSession, chatId: ChatID) {
    this.#form = new ActionForm(session)
    this.#chatId = chatId
    this.keepLastDays = computed(() => {
      const range = this.#range.get()
      if (range === "all") return 0
      if (range === "custom") return this.#customDays.get()
      return Number(range)
    })
    this.confirmation = computed(() => {
      const days = this.keepLastDays.get()
      const what = days === 0 ? "all history" : `history older than ${days} ${days === 1 ? "day" : "days"}`
      return `This will delete ${what} from this chat for everyone. This can't be undone.`
    })
  }

  get busy(): ReadSignal<boolean> {
    return this.#form.busy
  }

  get error(): ReadSignal<string | undefined> {
    return this.#form.error
  }

  setRange(range: HistoryRange): void {
    this.#range.set(range)
    this.#changed()
  }

  /** Whole days from 1 to `MAX_KEEP_DAYS`; anything else is clamped. */
  setCustomDays(days: number): void {
    this.#customDays.set(Number.isFinite(days) ? Math.min(MAX_KEEP_DAYS, Math.max(1, Math.round(days))) : 1)
    this.#changed()
  }

  setDeleteReplyThreads(on: boolean): void {
    this.#deleteReplyThreads.set(on)
    this.#changed()
  }

  /** Back to the defaults (the dialog opens fresh each time). */
  reset(): void {
    this.#range.set("90")
    this.#customDays.set(90)
    this.#deleteReplyThreads.set(false)
    this.#confirming.set(false)
    this.#form.clearError()
  }

  /** The first press asks; the second sends. Resolves true once the server has deleted it. */
  async submit(): Promise<boolean> {
    if (this.#form.busy.peek()) return false
    if (!this.#confirming.peek()) {
      this.#confirming.set(true)
      return false
    }
    const outcome = await this.#form.run(
      {
        kind: "clearChatHistory",
        chatId: this.#chatId,
        keepLastDays: this.keepLastDays.peek(),
        ...(this.#deleteReplyThreads.peek() ? { deleteReplyThreads: true } : {}),
      },
      "delete the history",
    )
    this.#confirming.set(false)
    return outcome !== undefined
  }

  /** Changing a choice takes back the pending confirmation. */
  #changed(): void {
    this.#confirming.set(false)
    this.#form.clearError()
  }

  dispose(): void {
    this.#form.dispose()
  }
}
