import { sdkError } from "./contract.js"

/** Hermes retries a failed send within a few seconds; a later identical message is a new one. */
const RETRY_WINDOW_MS = 60_000

/**
 * A send that timed out may be in the chat already. Its retry reuses the same random ID, so
 * Inline returns the first message instead of posting a second one.
 */
export class SendRetryIds {
  private readonly timedOut = new Map<string, { randomId: bigint; expiresAt: number }>()

  constructor(private readonly newId: () => bigint) {}

  /** `key` identifies the whole message: where it goes and everything in it. */
  async send<T>(key: string, send: (randomId: bigint) => Promise<T>): Promise<T> {
    const now = Date.now()
    for (const [old, { expiresAt }] of this.timedOut) {
      if (expiresAt <= now) this.timedOut.delete(old)
    }
    const randomId = this.timedOut.get(key)?.randomId ?? this.newId()
    this.timedOut.delete(key)
    try {
      return await send(randomId)
    } catch (error) {
      if (sdkError(error)?.code === "timeout") {
        this.timedOut.set(key, { randomId, expiresAt: Date.now() + RETRY_WINDOW_MS })
      }
      throw error
    }
  }
}
