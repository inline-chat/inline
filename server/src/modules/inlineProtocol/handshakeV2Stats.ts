import type { HandshakeV2ServerEvent } from "@inline-chat/protocol/server"

const MAXIMUM_COUNTERS = 64

/**
 * Counts handshake v2 outcomes and reports one summary per window. Every ClientHello is a
 * chosen-ciphertext query against a long-lived static key, so the rate per key is watched, and
 * the supported-suite masks show what share of clients could use each suite, which is what a
 * retirement date is decided from. There is no timer: a later event reports the finished window.
 */
export class HandshakeV2Stats {
  readonly #counts = new Map<string, number>()
  #windowStartedAt: number

  constructor(
    private readonly windowMs: number,
    private readonly report: (counts: Record<string, number>, windowMs: number) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.#windowStartedAt = now()
  }

  record(event: HandshakeV2ServerEvent): void {
    const now = this.now()
    if (now - this.#windowStartedAt >= this.windowMs) this.flush(now)
    if (event.kind === "client_hello") {
      this.#add("client_hello")
      this.#add(event.temporary ? "client_hello.temporary" : "client_hello.permanent")
      // Only keys this server holds reach here, and a mask is 32 client-chosen bits, so both
      // are bounded by the counter limit rather than trusted to be few.
      this.#add(`server_key.${Buffer.from(event.serverKeyId).toString("hex")}`)
      this.#add(`supported_suites.${event.supportedSuites >>> 0}`)
    } else if (event.kind === "rejected") {
      this.#add(`rejected.${event.code}`)
    } else {
      this.#add(`client_finished.${event.outcome}`)
    }
  }

  flush(now = this.now()): void {
    const elapsed = now - this.#windowStartedAt
    this.#windowStartedAt = now
    if (this.#counts.size === 0) return
    const counts = Object.fromEntries(this.#counts)
    this.#counts.clear()
    this.report(counts, elapsed)
  }

  #add(name: string): void {
    const key = this.#counts.has(name) || this.#counts.size < MAXIMUM_COUNTERS ? name : "other"
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1)
  }
}
