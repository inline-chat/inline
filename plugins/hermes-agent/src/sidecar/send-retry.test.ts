import { afterEach, describe, expect, it, vi } from "vitest"
import { SendRetryIds } from "./send-retry.js"

afterEach(() => {
  vi.useRealTimers()
})

// The way the SDK's sendMessage reports a failed request.
const failed = (code: string) =>
  new Error(`sendMessage: request failed (${code})`, { cause: Object.assign(new Error(code), { code }) })

function sender() {
  let next = 0n
  const ids = new SendRetryIds(() => ++next)
  const used: bigint[] = []
  const send = (key: string, error?: Error) => ids.send(key, async (randomId) => {
    used.push(randomId)
    if (error) throw error
  }).catch(() => {})
  return { send, used }
}

describe("send retries", () => {
  it("reuses the random ID until the retry of a timed out send settles", async () => {
    const { send, used } = sender()
    await send("hello", failed("timeout"))
    await send("other")
    await send("hello", failed("timeout"))
    await send("hello")
    await send("hello")
    expect(used).toEqual([1n, 2n, 1n, 1n, 3n])
  })

  it("gives separate messages their own ID", async () => {
    vi.useFakeTimers()
    const { send, used } = sender()
    await send("same")
    await send("same")
    // Refused, so nothing was posted that a retry could repeat.
    await send("same", failed("rpc-error"))
    await send("same", failed("timeout"))
    vi.advanceTimersByTime(60_000)
    await send("same")
    expect(used).toEqual([1n, 2n, 3n, 4n, 5n])
  })
})
