import type { CachedMediaUsage, Intent, IntentResult } from "@inline/core-protocol"
import { expect, it } from "vitest"
import { CachedMedia } from "./cached-media"

/** The core: each question waits until the test answers it. */
const setup = () => {
  const asked: { intent: Intent; answer: (result: Partial<IntentResult>) => Promise<void> }[] = []
  const client = {
    store: { waitFor: () => undefined },
    intent: (intent: Intent) => {
      let resolve!: (result: IntentResult) => void
      const result = new Promise<IntentResult>((done) => (resolve = done))
      asked.push({
        intent,
        answer: async (value) => {
          resolve({ tx: "t", status: "confirmed", ...value } as IntentResult)
          await new Promise((done) => setTimeout(done))
        },
      })
      return Object.assign(result, { tx: "t" })
    },
  }
  const media = new CachedMedia({ client, intents: undefined } as never)
  const usage = (bytes: number, limitBytes = 1_000): { cachedMedia: CachedMediaUsage } => ({ cachedMedia: { bytes, limitBytes } })
  return { media, asked, usage, last: () => asked.at(-1)! }
}

it("a look while it clears does not put half the size there", async () => {
  const { media, asked, usage, last } = setup()
  void media.refresh()
  await last().answer(usage(900))
  void media.refresh()
  const look = last()
  void media.clear()
  void media.refresh()
  expect(asked).toHaveLength(3)
  await look.answer(usage(600))
  expect(media.usage.peek()?.bytes).toBe(900)
  await last().answer(usage(0))
  expect([media.usage.peek()?.bytes, media.state.peek()]).toEqual([0, "cleared"])
})

it("says that a limit was refused, puts the old one back, and has forgotten it at the next look", async () => {
  const { media, usage, last } = setup()
  void media.refresh()
  await last().answer(usage(900))
  void media.setLimit(500)
  expect(media.usage.peek()?.limitBytes).toBe(500)
  await last().answer({ status: "rejected", reason: "server" })
  expect([media.usage.peek()?.limitBytes, media.state.peek()]).toEqual([1_000, "limitFailed"])
  void media.refresh()
  await last().answer(usage(900))
  expect(media.state.peek()).toBe("idle")
})

it("is unavailable where the core keeps none", async () => {
  const { media, last } = setup()
  void media.refresh()
  await last().answer({ status: "rejected", reason: "invalid" })
  expect(media.unavailable.peek()).toBe(true)
})
