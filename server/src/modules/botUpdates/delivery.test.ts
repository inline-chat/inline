import { describe, expect, it } from "bun:test"
import type { WebhookDeliveryClaim } from "@in/server/db/models/botUpdates"
import { tagQuery, withQueryTags } from "@in/server/db/queryTags"
import {
  BotWebhookDeliveryWorker,
  type BotWebhookDeliveryWorkerOptions,
  makeBotWebhookTransport,
  webhookRetryDelayMs,
} from "./delivery"

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

const claimFor = (botUserId: number, updateId = 1) =>
  ({ stream: { botUserId }, update: { update_id: updateId } }) as WebhookDeliveryClaim

describe("bot webhook delivery", () => {
  it("checks delivery authority after DNS and before opening an HTTPS request", async () => {
    const steps: string[] = []
    const transport = makeBotWebhookTransport({
      resolve: async (rawUrl) => {
        steps.push("dns")
        return { url: new URL(rawUrl), address: "8.8.8.8", family: 4 }
      },
      request: () => {
        steps.push("request")
        throw new Error("synthetic request boundary")
      },
    })
    const input = { rawUrl: "https://receiver.test/webhook", body: "{}", headers: {} }
    expect(await transport({ ...input, beforeConnect: async () => { steps.push("authority"); return false } })).toBeUndefined()
    expect(steps).toEqual(["dns", "authority"])
    steps.length = 0
    await expect(transport({ ...input, beforeConnect: async () => { steps.push("authority"); return true } }))
      .rejects.toThrow("synthetic request boundary")
    expect(steps).toEqual(["dns", "authority", "request"])
  })

  it("uses bounded increasing retry delays", () => {
    const original = Math.random
    Math.random = () => 0
    try {
      expect(webhookRetryDelayMs(1)).toBe(10_000)
      expect(webhookRetryDelayMs(2)).toBe(30_000)
      expect(webhookRetryDelayMs(9)).toBeLessThanOrEqual(3_600_000)
    } finally {
      Math.random = original
    }
  })

  it("serializes polls and drains active delivery before stopping", async () => {
    let intervalCallback:
      | (() => void)
      | undefined
    let clearCount = 0
    let runs = 0
    let finishRun = (): void => {}
    const activeRun = new Promise<void>(
      (resolve) => {
        finishRun = resolve
      },
    )
    const intervalId = Symbol(
      "interval",
    ) as unknown as ReturnType<
      typeof setInterval
    >
    const worker =
      new BotWebhookDeliveryWorker({
        cleanup: async () => {},
        claim: async () => {
          runs += 1
          return [claimFor(1)]
        },
        deliver: () => activeRun,
        setIntervalFn: ((
          handler: () => void,
        ) => {
          intervalCallback = handler
          return intervalId
        }) as typeof setInterval,
        clearIntervalFn: ((id) => {
          if (id === intervalId) {
            clearCount += 1
          }
        }) as typeof clearInterval,
      })

    expect(worker.start()).toBe(true)
    const firstPoll = worker.pollOnce()
    const secondPoll = worker.pollOnce()
    expect(firstPoll).toBe(secondPoll)
    expect(runs).toBe(1)

    let stopped = false
    const stopping = worker
      .stop()
      .then(() => {
        stopped = true
      })
    await Promise.resolve()
    expect(stopped).toBe(false)
    expect(clearCount).toBe(1)

    intervalCallback?.()
    expect(runs).toBe(1)
    finishRun()
    await stopping
    expect(stopped).toBe(true)
  })

  it("backs off the delivery queries while idle and resumes on claimed work or an appended update", async () => {
    let tick: (() => void) | undefined
    let runs = 0
    let claimed = 0
    const delivering = Promise.withResolvers<void>()
    let wakeListener: (() => void) | undefined
    let unsubscribed = 0
    const worker = new BotWebhookDeliveryWorker({
      pollIntervalMs: 2_500,
      maximumIdleIntervalMs: 10_000,
      cleanup: async () => {},
      claim: async () => { runs += 1; return claimed > 0 ? [claimFor(1)] : [] },
      // Still running, so its end does not add a poll here.
      deliver: () => delivering.promise,
      onWork: (listener) => { wakeListener = listener; return () => { unsubscribed += 1 } },
      setIntervalFn: ((handler: () => void, _timeout: number) => {
        tick = handler
        return Symbol("interval") as unknown as ReturnType<typeof setInterval>
      }) as typeof setInterval,
      clearIntervalFn: (() => {}) as typeof clearInterval,
    })
    expect(worker.start()).toBe(true)
    await worker.pollOnce()
    expect(runs).toBe(1)
    expect(worker.idleMultiplier).toBe(2)

    const runsPerTick: number[] = []
    for (let index = 0; index < 6; index += 1) {
      tick?.()
      await settle()
      runsPerTick.push(runs)
    }
    // Tick 2 polls with a two-interval gap; the next poll waits four intervals (the cap) until tick 6.
    expect(runsPerTick).toEqual([1, 2, 2, 2, 2, 3])
    expect(worker.idleMultiplier).toBe(4)

    // An in-process append polls at once, without waiting for a tick.
    claimed = 1
    wakeListener?.()
    await settle()
    expect(runs).toBe(4)
    expect(worker.idleMultiplier).toBe(1)

    tick?.(); tick?.()
    await settle()
    expect(runs).toBe(5)
    expect(worker.idleMultiplier).toBe(1)
    delivering.resolve()
    await worker.stop()
    expect(unsubscribed).toBe(1)
  })

  const manualWorker = (options: BotWebhookDeliveryWorkerOptions) => {
    let wake = () => {}
    const worker = new BotWebhookDeliveryWorker({
      cleanup: async () => {},
      onWork: (listener) => { wake = listener; return () => {} },
      // Never ticks: every poll in these tests comes from a wake.
      setIntervalFn: (() => Symbol("interval")) as unknown as typeof setInterval,
      clearIntervalFn: (() => {}) as typeof clearInterval,
      ...options,
    })
    return { worker, wake: () => wake() }
  }

  it("keeps delivering to other bots while one endpoint hangs, without starting that bot's next update", async () => {
    const queue = [claimFor(1, 1)]
    const delivered: string[] = []
    const slow = Promise.withResolvers<void>()
    const { worker, wake } = manualWorker({
      claim: async (limit, busy) => {
        const due = queue.filter((claim) => !busy.includes(claim.stream.botUserId)).slice(0, limit)
        for (const claim of due) queue.splice(queue.indexOf(claim), 1)
        return due
      },
      deliver: async (claim) => {
        const name = `${claim.stream.botUserId}:${claim.update.update_id}`
        if (name === "1:1") await slow.promise
        delivered.push(name)
      },
    })
    worker.start()
    await settle()

    queue.push(claimFor(1, 2), claimFor(2, 1))
    wake()
    await settle()
    expect(delivered).toEqual(["2:1"])

    // The slow bot's next update starts as soon as the first one ends.
    slow.resolve()
    await settle()
    expect(delivered).toEqual(["2:1", "1:1", "1:2"])
    await worker.stop()
  })

  it("polls again for an update that arrives during a poll, and after a full batch", async () => {
    let polls = 0
    const reading = Promise.withResolvers<void>()
    const hanging = Promise.withResolvers<void>()
    const { worker, wake } = manualWorker({
      claim: async (limit) => {
        polls += 1
        if (polls === 1) await reading.promise
        return polls === 2 ? Array.from({ length: limit }, (_, index) => claimFor(1, index)) : []
      },
      deliver: () => hanging.promise,
    })
    worker.start()
    wake()
    wake()
    expect(polls).toBe(1)
    reading.resolve()
    await settle()
    expect(polls).toBe(3)
    hanging.resolve()
    await worker.stop()
  })

  it("does not tag its queries with the request that woke it", async () => {
    const queue: WebhookDeliveryClaim[] = []
    const queries: string[] = []
    const { worker, wake } = manualWorker({
      claim: async () => {
        queries.push(tagQuery("claim"))
        return queue.splice(0)
      },
      deliver: async () => { queries.push(tagQuery("deliver")) },
    })
    worker.start()
    await settle()

    queue.push(claimFor(1))
    withQueryTags({ rpc: "http" }, wake)
    await settle()
    expect(queries).toEqual(["claim", "claim", "deliver", "claim"])
    await worker.stop()
  })

  it("bounds the deliveries in flight", async () => {
    const limits: number[] = []
    const finish: (() => void)[] = []
    let botUserId = 0
    const { worker, wake } = manualWorker({
      maxInFlight: 2,
      claim: async (limit) => {
        limits.push(limit)
        return botUserId < 3 ? [claimFor(++botUserId)] : []
      },
      deliver: () => new Promise<void>((resolve) => { finish.push(resolve) }),
    })
    worker.start()
    await settle()
    wake()
    await settle()
    wake()
    await settle()
    expect(limits).toEqual([2, 1])
    expect(finish).toHaveLength(2)

    finish[0]!()
    await settle()
    expect(finish).toHaveLength(3)
    for (const done of finish) done()
    await worker.stop()
  })
})
