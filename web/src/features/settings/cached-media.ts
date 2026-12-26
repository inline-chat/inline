/**
 * The photos, videos and files downloaded to this device: what they take,
 * the most they may take, and clearing them. The core has them (`cachedMedia`).
 */

import type { CachedMediaUsage } from "@inline/core-protocol"
import { signal, type ReadSignal } from "@inline/reactive"
import { actionHandle, type AccountSession } from "@inline/view/features"

export type CachedMediaState = "idle" | "clearing" | "cleared" | "failed" | "limitFailed"

/** The Mac's choices that fit a browser. */
export const MEDIA_LIMITS: readonly { readonly value: number; readonly label: string }[] = [
  { value: 250_000_000, label: "250 MB" },
  { value: 500_000_000, label: "500 MB" },
  { value: 1_000_000_000, label: "1 GB" },
  { value: 5_000_000_000, label: "5 GB" },
]

export class CachedMedia {
  /** Undefined until the core has answered, and where this browser keeps none. */
  readonly usage: ReadSignal<CachedMediaUsage | undefined>
  readonly state: ReadSignal<CachedMediaState>
  /** The core has none to speak of: no storage here. */
  readonly unavailable: ReadSignal<boolean>
  readonly #usage = signal<CachedMediaUsage | undefined>(undefined)
  readonly #state = signal<CachedMediaState>("idle")
  readonly #unavailable = signal(false)
  /** Changes the core is still at: a look meanwhile would see half of them. */
  #changing = 0

  constructor(private readonly session: Pick<AccountSession, "client" | "intents">) {
    this.usage = this.#usage
    this.state = this.#state
    this.unavailable = this.#unavailable
  }

  /** As of now. What an earlier change ended with is not news. */
  async refresh(): Promise<void> {
    if (this.#changing > 0) return
    this.#state.set("idle")
    const usage = await this.#ask({})
    // A change began meanwhile: its answer is the newer one.
    if (this.#changing > 0) return
    if (usage) this.#usage.set(usage)
    this.#unavailable.set(this.#usage.peek() === undefined)
  }

  clear(): Promise<void> {
    if (this.#state.peek() === "clearing") return Promise.resolve()
    this.#state.set("clearing")
    return this.#change({ clear: true }, "cleared", "failed")
  }

  async setLimit(limitBytes: number): Promise<void> {
    const before = this.#usage.peek()
    if (!before || before.limitBytes === limitBytes) return
    this.#usage.set({ ...before, limitBytes })
    await this.#change({ limitBytes }, "idle", "limitFailed")
    if (this.#state.peek() === "limitFailed") this.#usage.set({ ...this.#usage.peek()!, limitBytes: before.limitBytes })
  }

  async #change(change: { clear?: boolean; limitBytes?: number }, done: CachedMediaState, failed: CachedMediaState): Promise<void> {
    this.#changing++
    const usage = await this.#ask(change)
    this.#changing--
    // The last one's answer has them all.
    if (usage && this.#changing === 0) this.#usage.set(usage)
    if (this.#changing === 0 || !usage) this.#state.set(usage ? done : failed)
  }

  async #ask(change: { clear?: boolean; limitBytes?: number }): Promise<CachedMediaUsage | undefined> {
    const { client, intents } = this.session
    const outcome = await actionHandle(client.intent({ kind: "cachedMedia", ...change }), "change the downloads", {
      store: client.store,
      tracker: intents,
    }).outcome
    return outcome.status === "confirmed" ? outcome.cachedMedia : undefined
  }
}
