/**
 * Unread mentions and reactions in one chat (Mac `ChatActivityNavigator` and
 * `ActivityJumpButton`): the "@" and "♥" buttons above jump-to-latest show
 * how many there are; a click goes to the oldest, a secondary click offers
 * Mark All as Read; a mention or reaction that stays on screen for a moment
 * counts as seen.
 *
 * The counts come with the dialog row (the server's `unreadActivity`
 * updates). Which messages they are is asked of the server
 * (`unreadActivity`, oldest first) when a count changes and when the
 * connection comes up, and kept here; a read (`readActivity`) is sent once
 * and the server's update brings the new counts to every device. A read that
 * was not confirmed is forgotten: the next list has the message again, and
 * nothing is retried on a timer.
 *
 * Framework-free. `watch` takes the message area's element.
 */

import type { DialogRow, Intent } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import { actionHandle, isOnline, type ActionOutcome, type IntentTracker } from "@inline/view/features"
import type { StoreClient } from "@inline/reactive"

export type ActivityKind = "mention" | "reaction"

export type ChatActivityOptions = {
  readonly chatId: ChatID
  readonly dialog: ReadSignal<DialogRow | undefined>
  readonly client: Pick<StoreClient, "intent" | "store" | "subscribe">
  readonly intents?: IntentTracker
  /** Show a message (a jump with the highlight). */
  readonly jumpTo: (messageId: MessageID) => void
  /** The page is shown and focused (only then is anything on screen "seen"). Default: always. */
  readonly attentive?: () => boolean
  /** How long a mention must stay on screen to count as seen. Mac `visibleDwell`. */
  readonly dwellMs?: number
}

const DWELL_MS = 1_000

export class ChatActivity {
  readonly #options: ChatActivityOptions
  readonly mentions: ReadSignal<number>
  readonly reactions: ReadSignal<number>
  /** Unread message IDs by kind, oldest first, as the server last listed them (minus what was read since). */
  readonly #ids = { mention: signal<readonly MessageID[]>([]), reaction: signal<readonly MessageID[]>([]) }
  /** Read (or being read) by this model: not listed again unless the read fails. */
  readonly #pendingRead = new Set<MessageID>()
  readonly #stop: Dispose
  #disposed = false

  constructor(options: ChatActivityOptions) {
    this.#options = options
    this.mentions = computed(() => Math.max(0, options.dialog.get()?.unreadMentionsCount ?? 0))
    this.reactions = computed(() => Math.max(0, options.dialog.get()?.unreadReactionsCount ?? 0))
    const core = options.client.subscribe({ kind: "core" })
    const online = computed(() => {
      const resource = core.resource.get()
      return resource?.kind === "core" && isOnline(resource.connection)
    })
    // List the messages again whenever a count changes (a new mention, a read elsewhere), and when the
    // connection comes up: the core refuses the request without one.
    const follow = (kind: ActivityKind, unread: ReadSignal<number>) =>
      effect(() => {
        const count = unread.get()
        if (online.get() || count === 0) untracked(() => void this.#refill(kind, count))
      })
    const stopMentions = follow("mention", this.mentions)
    const stopReactions = follow("reaction", this.reactions)
    this.#stop = () => {
      stopMentions()
      stopReactions()
      core.unsubscribe()
    }
  }

  /** Go to the oldest unread mention (or reaction) and count it as seen. */
  async next(kind: ActivityKind): Promise<void> {
    let id = this.#ids[kind].peek()[0]
    if (id === undefined) {
      await this.#refill(kind, kind === "mention" ? this.mentions.peek() : this.reactions.peek())
      id = this.#ids[kind].peek()[0]
    }
    if (id === undefined || this.#disposed) return
    this.#options.jumpTo(id)
    this.#read([id])
  }

  /** Mark every unread mention (or reaction) of this chat as seen. */
  markAllRead(kind: ActivityKind): void {
    this.#ids[kind].set([])
    void this.#intent(
      { kind: "readActivity", chatId: this.#options.chatId, ...(kind === "mention" ? { allMentions: true } : { allReactions: true }) },
      "mark them as read",
    )
  }

  /**
   * Count mentions and reactions that stay on screen for the dwell as seen.
   * Checks once a second while there is something unread; nothing runs when
   * the counts are zero. Returns a function that stops watching.
   */
  watch(root: HTMLElement): Dispose {
    const dwell = this.#options.dwellMs ?? DWELL_MS
    const view = root.ownerDocument.defaultView
    let seenSince = new Map<MessageID, number>()
    let timer: number | undefined
    const check = () => {
      if (this.#options.attentive && !this.#options.attentive()) {
        seenSince = new Map()
        return
      }
      const area = root.getBoundingClientRect()
      const now = Date.now()
      const next = new Map<MessageID, number>()
      const due: MessageID[] = []
      for (const id of [...this.#ids.mention.peek(), ...this.#ids.reaction.peek()]) {
        if (this.#pendingRead.has(id)) continue
        // By message ID: a message sent from this device keeps its client-key row ID.
        const element = root.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
        const box = element?.getBoundingClientRect()
        if (!box || box.bottom <= area.top || box.top >= area.bottom || box.height === 0) continue
        const since = seenSince.get(id) ?? now
        next.set(id, since)
        if (now - since >= dwell) due.push(id)
      }
      seenSince = next
      if (due.length > 0) this.#read(due)
    }
    const stop = effect(() => {
      const any = this.mentions.get() + this.reactions.get() > 0
      untracked(() => {
        if (any && timer === undefined && view) timer = view.setInterval(check, Math.min(500, dwell))
        if (!any && timer !== undefined) {
          view?.clearInterval(timer)
          timer = undefined
        }
      })
    })
    return () => {
      stop()
      if (timer !== undefined) view?.clearInterval(timer)
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#stop()
  }

  #read(ids: readonly MessageID[]): void {
    const fresh = ids.filter((id) => !this.#pendingRead.has(id))
    if (fresh.length === 0) return
    for (const id of fresh) this.#pendingRead.add(id)
    // Hidden at once, so the next tap moves on while the request is in flight.
    for (const kind of ["mention", "reaction"] as const) {
      this.#ids[kind].set(this.#ids[kind].peek().filter((id) => !fresh.includes(id)))
    }
    // Once confirmed, kept in `#pendingRead` for good: a refill answered after the read must not bring them back.
    // Otherwise the next refill lists them. Not put back here: a visible one would be sent again at once, and again.
    void this.#intent({ kind: "readActivity", chatId: this.#options.chatId, messageIds: [...fresh] }, "mark them as read").then(
      (outcome) => {
        if (outcome.status !== "confirmed") for (const id of fresh) this.#pendingRead.delete(id)
      },
    )
  }

  #refilling = { mention: 0, reaction: 0 }

  async #refill(kind: ActivityKind, count: number): Promise<void> {
    if (this.#disposed) return
    if (count === 0) {
      this.#ids[kind].set([])
      return
    }
    const ticket = ++this.#refilling[kind]
    const outcome = await this.#intent(
      { kind: "unreadActivity", chatId: this.#options.chatId, ...(kind === "reaction" ? { reactions: true } : {}) },
      "load the unread mentions",
    )
    // A newer refill started meanwhile: its answer wins.
    if (this.#disposed || ticket !== this.#refilling[kind] || outcome.status !== "confirmed") return
    this.#ids[kind].set((outcome.messageIds ?? []).filter((id) => !this.#pendingRead.has(id)))
  }

  #intent(intent: Intent, what: string): Promise<ActionOutcome> {
    const { client, intents } = this.#options
    return actionHandle(client.intent(intent), what, { store: client.store, ...(intents ? { tracker: intents } : {}) }).outcome
  }
}
