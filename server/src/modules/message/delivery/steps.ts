import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { Log } from "@in/server/utils/log"

const log = new Log("message.delivery")
const RETRY_DELAYS_MS = [500, 2_000]
/**
 * No step tries again this long after the message was stored. A step can wait out a five second lock
 * timeout, and what is left still has to end before the server's 40 second shutdown deadline.
 */
const RETRY_WINDOW_MS = 15_000

/**
 * Runs what follows a committed message. The message is already stored, so no
 * step may fail the send or stop the steps after it: a failed step is logged
 * with its name and answers undefined.
 */
export class DeliverySteps {
  private readonly startedAt = Date.now()

  constructor(
    private readonly message: { chatId: number; messageId: number },
    private readonly retryDelaysMs: readonly number[] = RETRY_DELAYS_MS,
  ) {}

  /** One attempt. */
  async run<T>(name: string, work: () => T | Promise<T>): Promise<T | undefined> {
    try {
      return await work()
    } catch (error) {
      this.report(name, error)
      return undefined
    }
  }

  /** For work that is safe to repeat: tries again after a short pause before giving up. */
  async retry<T>(name: string, work: (attempt: number) => Promise<T>): Promise<T | undefined> {
    for (const [attempt, delayMs] of this.retryDelaysMs.entries()) {
      try {
        return await work(attempt)
      } catch (error) {
        if (Date.now() - this.startedAt > RETRY_WINDOW_MS) {
          this.report(name, error)
          return undefined
        }
        log.warn(`Failed to ${name}, trying again`, { ...this.message, attempt, error })
        await Bun.sleep(delayMs)
      }
    }
    return this.run(name, () => work(this.retryDelaysMs.length))
  }

  /** For modules that queue and track their own work: a failure to queue it is caught here. */
  start(name: string, work: () => void): void {
    try {
      work()
    } catch (error) {
      this.report(name, error)
    }
  }

  /** Continues without holding up the send. Shutdown waits for it. */
  background(name: string, work: () => unknown): void {
    applicationBackgroundWork.track(this.run(name, work))
  }

  /** Waits for the work, but no longer than `ms`; past that it carries on in the background. */
  async waitAtMost(ms: number, name: string, work: () => Promise<void>): Promise<void> {
    const running = this.run(name, work)
    applicationBackgroundWork.track(running)
    const { promise: timeout, resolve } = Promise.withResolvers<void>()
    const timer = setTimeout(resolve, ms)
    await Promise.race([running, timeout])
    clearTimeout(timer)
  }

  private report(name: string, error: unknown): void {
    log.error(`Failed to ${name}`, { ...this.message, error })
  }
}
