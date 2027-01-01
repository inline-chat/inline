import type { Zen } from "@inline-chat/protocol/core"
import { internalMessaging } from "@in/server/modules/internalMessaging/service"

export type ZenStore = {
  command(name: string, args: string[]): Promise<unknown | undefined>
  key(suffix: string): string
}

const brokerStore: ZenStore = {
  command: (name, args) => internalMessaging.sendCommand(name, args),
  key: (suffix) => internalMessaging.key(suffix),
}

/** The longest one call keeps Zen on. A client that needs longer renews it. */
export const ZEN_MAX_SECONDS = 24 * 60 * 60

const OFF: Zen = { until: 0n }

/**
 * Zen is one expiring value for each user, its end in Unix seconds, so it ends by itself when the
 * client that keeps it on stops renewing. Every answer is undefined while the broker is unavailable.
 */
export class ZenState {
  constructor(
    private readonly store: ZenStore = brokerStore,
    private readonly now: () => number = Date.now,
  ) {}

  start(userId: number, seconds: number): Promise<Zen | undefined> {
    return this.set(userId, seconds, [])
  }

  /** Off when it ended meanwhile: only `start` turns it on. */
  renew(userId: number, seconds: number): Promise<Zen | undefined> {
    return this.set(userId, seconds, ["XX"])
  }

  /** Whether it was on. */
  async end(userId: number): Promise<boolean | undefined> {
    const removed = await this.store.command("DEL", [this.key(userId)])
    return removed === undefined ? undefined : Number(removed) > 0
  }

  async get(userId: number): Promise<Zen | undefined> {
    const value = await this.store.command("GET", [this.key(userId)])
    if (value === undefined) return undefined
    return typeof value === "string" ? { until: BigInt(value) } : OFF
  }

  /** Unavailable counts as off, so a broken broker never holds a notification back. */
  async isOn(userId: number): Promise<boolean> {
    const zen = await this.get(userId)
    return zen !== undefined && zen.until > 0n
  }

  private async set(userId: number, seconds: number, condition: string[]): Promise<Zen | undefined> {
    const until = String(Math.floor(this.now() / 1_000) + seconds)
    const result = await this.store.command("SET", [this.key(userId), until, "EX", String(seconds), ...condition])
    if (result === undefined) return undefined
    return result === null ? OFF : { until: BigInt(until) }
  }

  private key(userId: number): string {
    return this.store.key(`zen:${userId}`)
  }
}

export const zenState = new ZenState()
