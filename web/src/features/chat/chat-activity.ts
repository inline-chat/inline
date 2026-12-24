/**
 * Unread mentions and reactions in one chat (Mac `ChatActivityNavigator` and
 * `ActivityJumpButton`): the "@" and "♥" buttons above jump-to-latest show
 * how many there are; a click goes to the oldest, a secondary click offers
 * Mark All as Read; one that stays on screen for a moment counts as seen.
 *
 * The dialog row has the counts (the server's `unreadActivity` updates).
 * Which messages they are is asked of the server (`unreadActivity`, oldest
 * first) when a count changes and when the connection comes up, and kept
 * here; a read (`readActivity`) is sent once and the server's update brings
 * the new counts to every device. The buttons count what was listed, less
 * what was read here since and what is on screen: a button goes when its last
 * message is seen, not when the server has answered, and a reaction to a
 * message in view shows none. A read that fails is not sent again on a timer:
 * the next list has the message again.
 *
 * Framework-free. `watch` takes the message area's element.
 */

import type { DialogRow, Intent } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { batch, computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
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

const DWELL_MS = 200
/** The most messages the core asks for: a shorter list is all of them. */
const LIST_LIMIT = 100

const KINDS = ["mention", "reaction"] as const satisfies readonly ActivityKind[]

/**
 * Unread messages, oldest first, as the server listed them for its `count`,
 * less those read here since. `more`: how many it counts beyond its list.
 */
type Listed = { readonly count: number; readonly ids: readonly MessageID[]; readonly more: number }

const NOTHING: Listed = { count: 0, ids: [], more: 0 }

export class ChatActivity {
  readonly #options: ChatActivityOptions
  /** What the buttons show. */
  readonly mentions: ReadSignal<number>
  readonly reactions: ReadSignal<number>
  /** The server's counts. */
  readonly #counts: Record<ActivityKind, ReadSignal<number>>
  /** Undefined until a list came: the server's count is all there is. */
  readonly #listed = { mention: signal<Listed | undefined>(undefined), reaction: signal<Listed | undefined>(undefined) }
  /** Listed messages that are on screen, and since when. */
  readonly #onScreen = signal<ReadonlyMap<MessageID, number>>(new Map())
  /** When a read was confirmed, by `#clock`, and `Infinity` until then: a list asked for before that may still have it. */
  readonly #reads = new Map<MessageID, number>()
  #clock = 0
  /** The last list asked for; an older one's answer is dropped. */
  readonly #asked = { mention: 0, reaction: 0 }
  /** Kinds whose list had a message with a read on its way: it may be unread again since. */
  readonly #doubted = new Set<ActivityKind>()
  /** Look at what is on screen now, while something watches. */
  #look: (() => void) | undefined
  readonly #stop: Dispose
  #disposed = false

  constructor(options: ChatActivityOptions) {
    this.#options = options
    this.#counts = {
      mention: computed(() => Math.max(0, options.dialog.get()?.unreadMentionsCount ?? 0)),
      reaction: computed(() => Math.max(0, options.dialog.get()?.unreadReactionsCount ?? 0)),
    }
    const shown = (kind: ActivityKind) =>
      computed(() => {
        const count = this.#counts[kind].get()
        const listed = this.#listed[kind].get()
        if (count === 0 || !listed) return count
        const onScreen = this.#onScreen.get()
        return listed.ids.filter((id) => !onScreen.has(id)).length + listed.more
      })
    this.mentions = shown("mention")
    this.reactions = shown("reaction")
    const core = options.client.subscribe({ kind: "core" })
    const online = computed(() => {
      const resource = core.resource.get()
      return resource?.kind === "core" && isOnline(resource.connection)
    })
    // List the messages again whenever a count changes (a new mention, a read elsewhere), and when the
    // connection comes up: the core refuses the request without one.
    const stops = KINDS.map((kind) =>
      effect(() => {
        const count = this.#counts[kind].get()
        const canList = online.get() || count === 0
        untracked(() => {
          if (canList) void this.#refill(kind)
          else if (this.#listed[kind].peek()?.count !== count) this.#listed[kind].set(undefined)
        })
      }),
    )
    this.#stop = () => {
      for (const stop of stops) stop()
      core.unsubscribe()
    }
  }

  /** Go to the oldest unread mention (or reaction) that is not on screen and count it as seen. */
  async next(kind: ActivityKind): Promise<void> {
    if (!this.#listed[kind].peek()?.ids.length) await this.#refill(kind)
    const ids = this.#listed[kind].peek()?.ids ?? []
    const onScreen = this.#onScreen.peek()
    const id = ids.find((id) => !onScreen.has(id)) ?? ids[0]
    if (id === undefined || this.#disposed) return
    this.#options.jumpTo(id)
    this.#see([id])
  }

  /** Mark every unread mention (or reaction) of this chat as seen. */
  markAllRead(kind: ActivityKind): void {
    const ids = this.#listed[kind].peek()?.ids ?? []
    this.#list(kind, NOTHING)
    void this.#read(ids, kind === "mention" ? { allMentions: true } : { allReactions: true }).then((confirmed) => {
      if (!confirmed) void this.#refill(kind)
    })
  }

  /**
   * Count listed messages that stay on screen for the dwell as seen. Looks a
   * few times in each dwell while something is listed; nothing runs when
   * nothing is. Returns a function that stops watching.
   */
  watch(root: HTMLElement): Dispose {
    const dwell = this.#options.dwellMs ?? DWELL_MS
    const view = root.ownerDocument.defaultView
    let timer: number | undefined
    const look = () => {
      const now = Date.now()
      const before = this.#onScreen.peek()
      const onScreen = new Map<MessageID, number>()
      if (this.#options.attentive?.() ?? true) {
        const area = root.getBoundingClientRect()
        for (const id of KINDS.flatMap((kind) => this.#listed[kind].peek()?.ids ?? [])) {
          // By message ID: a message sent from this device keeps its client-key row ID.
          const box = root.querySelector(`[data-message-id="${CSS.escape(id)}"]`)?.getBoundingClientRect()
          if (box && box.height > 0 && box.bottom > area.top && box.top < area.bottom) onScreen.set(id, before.get(id) ?? now)
        }
      }
      const seen = Array.from(onScreen).flatMap(([id, since]) => (now - since >= dwell ? [id] : []))
      batch(() => {
        if (onScreen.size !== before.size || Array.from(onScreen.keys()).some((id) => !before.has(id))) this.#onScreen.set(onScreen)
        if (seen.length > 0) this.#see(seen)
      })
    }
    this.#look = look
    const stop = effect(() => {
      const any = KINDS.some((kind) => this.#listed[kind].get()?.ids.length)
      untracked(() => {
        if (any && timer === undefined) timer = view?.setInterval(look, dwell / 2)
        if (!any && timer !== undefined) {
          view?.clearInterval(timer)
          timer = undefined
        }
      })
    })
    return () => {
      stop()
      if (timer !== undefined) view?.clearInterval(timer)
      if (this.#look === look) this.#look = undefined
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#stop()
  }

  #see(ids: readonly MessageID[]): void {
    batch(() => {
      for (const kind of KINDS) {
        const listed = this.#listed[kind].peek()
        if (listed?.ids.some((id) => ids.includes(id))) this.#listed[kind].set({ ...listed, ids: listed.ids.filter((id) => !ids.includes(id)) })
      }
    })
    void this.#read(ids)
  }

  /** Send a read of these messages, or of all of a kind and these with it. Resolves with whether the server took it. */
  async #read(ids: readonly MessageID[], all: { allMentions?: true; allReactions?: true } = {}): Promise<boolean> {
    for (const id of ids) this.#reads.set(id, Infinity)
    const intent: Intent = { kind: "readActivity", chatId: this.#options.chatId, ...(ids.length > 0 ? { messageIds: [...ids] } : {}), ...all }
    const confirmed = (await this.#intent(intent, "mark them as read")).status === "confirmed"
    const at = ++this.#clock
    for (const id of ids) {
      if (confirmed) this.#reads.set(id, at)
      else this.#reads.delete(id)
    }
    if (confirmed) for (const kind of KINDS) if (this.#doubted.delete(kind)) void this.#refill(kind)
    return confirmed
  }

  async #refill(kind: ActivityKind): Promise<void> {
    if (this.#disposed) return
    const ticket = ++this.#asked[kind]
    const count = this.#counts[kind].peek()
    if (count === 0) return this.#list(kind, NOTHING)
    const at = ++this.#clock
    const outcome = await this.#intent(
      { kind: "unreadActivity", chatId: this.#options.chatId, ...(kind === "reaction" ? { reactions: true } : {}) },
      "load the unread mentions",
    )
    if (this.#disposed || ticket !== this.#asked[kind]) return
    if (outcome.status !== "confirmed") return this.#listed[kind].set(undefined)
    const listed = outcome.messageIds ?? []
    const readAt = (id: MessageID) => this.#reads.get(id) ?? 0
    if (listed.some((id) => readAt(id) === Infinity)) this.#doubted.add(kind)
    this.#list(kind, { count, ids: listed.filter((id) => readAt(id) < at), more: listed.length < LIST_LIMIT ? 0 : Math.max(0, count - listed.length) })
  }

  /** What is on screen of a new list is known with it, so no button shows for it first. */
  #list(kind: ActivityKind, listed: Listed): void {
    batch(() => {
      this.#listed[kind].set(listed)
      this.#look?.()
    })
  }

  #intent(intent: Intent, what: string): Promise<ActionOutcome> {
    const { client, intents } = this.#options
    return actionHandle(client.intent(intent), what, { store: client.store, ...(intents ? { tracker: intents } : {}) }).outcome
  }
}
