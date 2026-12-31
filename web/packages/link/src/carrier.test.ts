import type { Command, Intent } from "@inline/core-protocol"
import type { PortLike } from "@inline/link"
import { connectCarrier, postFault, serveCore, workerCore, type WorkerLike } from "@inline/link"
import { FakeCore, FakeDurable, RecordingUi } from "@inline/link/testing"
import { Log, LogRingBuffer } from "@inline/log"
import { describe, expect, it, vi } from "vitest"

type ChatId = Extract<Intent, { kind: "sendText" }>["chatId"]
const chat = "11" as ChatId

const send = (tx: string, text: string): Command => ({
  kind: "intent",
  tx,
  intent: { kind: "sendText", chatId: chat, clientKey: tx, text },
})

/** Waits for real port deliveries (macrotasks) without timers. */
const until = async (condition: () => boolean, turns = 2_000) => {
  for (let i = 0; i < turns; i++) {
    if (condition()) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error("condition not reached")
}

const pair = () => {
  // A real MessageChannel: every message is structured-cloned across it.
  const channel = new MessageChannel()
  return { core: channel.port1 as unknown as PortLike, ui: channel.port2 as unknown as PortLike, channel }
}

describe("worker carrier", () => {
  it("answers with what the core has logged, and with nothing once it is gone", async () => {
    const ports = pair()
    const logs = new LogRingBuffer(10)
    const log = new Log("Core.Host", { sink: false, recordSinks: [logs] })
    serveCore(ports.core, () => new FakeCore(new FakeDurable()), { logs })
    const handle = connectCarrier(ports.ui)
    log.withScope("Account").error("sync.failed", { error: new Error("timed out") })
    expect(await handle.logs()).toMatchObject([{ level: "error", scope: "Core.Host.Account", event: "sync.failed", fields: { error: { message: "timed out" } } }])
    const asked = handle.logs()
    handle.terminate()
    expect(await asked).toBeUndefined()
    expect(await handle.logs()).toBeUndefined()
  })

  it("hands over a fault of the core at once, one logged while the core failed to start too", async () => {
    const ports = pair()
    const faults: unknown[] = []
    const handle = connectCarrier(ports.ui, { log: new Log("Link", { sink: false }), onFault: (record) => faults.push(record) })
    const exits: string[] = []
    handle.onExit((reason) => exits.push(reason))
    const log = new Log("Link", { sink: false, recordSinks: [{ write: (record) => postFault(ports.core, record) }] })
    serveCore(ports.core, () => { throw new Error("no storage") }, { log })
    await until(() => exits.length === 1)
    expect(faults).toMatchObject([{ level: "error", event: "core failed to start", fields: { error: { message: "no storage" } } }])
  })

  it("logs what a worker died of on the page: its own log is gone with it", () => {
    const run = (event: object) => {
      const worker = Object.assign(new EventTarget(), { postMessage: () => {}, terminate: () => {} }) as unknown as WorkerLike & EventTarget
      const logs = new LogRingBuffer(10)
      const exits: string[] = []
      workerCore(() => worker, { log: new Log("Link", { sink: false, recordSinks: [logs] }) })().onExit((reason) => exits.push(reason))
      worker.dispatchEvent(Object.assign(new Event("error"), event))
      expect(exits).toEqual(["worker error"])
      return logs.snapshot()[0]
    }
    const filename = "http://localhost:8023/assets/core.worker-Zz12_-Yx.js"
    // As Chrome and Safari say it.
    expect(run({ message: "Uncaught TypeError: boom", filename, lineno: 1, colno: 23 })).toMatchObject({
      level: "error", event: "core crashed", fields: { error: { name: "TypeError", stack: "    at core.worker-Zz12_-Yx.js:1:23" } },
    })
    expect(run({ message: "RangeError: boom", filename, lineno: 1, colno: 53 })).toMatchObject({ fields: { error: { name: "RangeError" } } })
    expect(run({ message: "Uncaught Alice: hi", filename, lineno: 1, colno: 1 })).toMatchObject({ fields: { error: { name: "Error" } } })
  })

  it("says that a worker did not load only while the page stays: Safari says it of every page that is left meanwhile", () => {
    vi.useFakeTimers()
    try {
      const worker = Object.assign(new EventTarget(), { postMessage: () => {}, terminate: () => {} }) as unknown as WorkerLike & EventTarget
      const logs = new LogRingBuffer(10)
      const exits: string[] = []
      workerCore(() => worker, { log: new Log("Link", { sink: false, recordSinks: [logs] }) })().onExit((reason) => exits.push(reason))
      // A plain event, without a place.
      worker.dispatchEvent(new Event("error"))
      expect(exits).toEqual(["worker error"])
      const crashes = () => logs.snapshot().filter((record) => record.event === "core crashed")
      // `pagehide` follows within some milliseconds, and a page that is left runs no timers.
      vi.advanceTimersByTime(100)
      expect(crashes()).toEqual([])
      vi.advanceTimersByTime(1000)
      expect(crashes()).toMatchObject([{ fields: { error: { name: "Error", message: "The worker did not load" } } }])
      expect(JSON.stringify(crashes())).not.toContain("stack")
    } finally {
      vi.useRealTimers()
    }
  })

  it("round-trips commands and patches in order across a real port", async () => {
    const ports = pair()
    const durable = new FakeDurable()
    serveCore(ports.core, () => new FakeCore(durable))
    const handle = connectCarrier(ports.ui)
    const endpoint = handle.open("tab-a")
    const ui = new RecordingUi(endpoint)

    endpoint.post({ kind: "subscribe", sub: 1, query: { kind: "core" } })
    endpoint.post({ kind: "subscribe", sub: 2, query: { kind: "chatWindow", chatId: chat, anchor: "latest" } })
    const txs = Array.from({ length: 25 }, (_, i) => `tx-${i}`)
    for (const tx of txs) endpoint.post(send(tx, `message ${tx}`))

    await until(() => ui.settled.length === txs.length)

    const core = durable.cores[0]!
    expect(core.received.map((command) => command.kind)).toEqual([
      "subscribe",
      "subscribe",
      ...txs.map(() => "intent"),
    ])
    expect(core.commandsOf("intent").map((command) => command.tx)).toEqual(txs)
    expect(ui.settled.map((result) => result.tx)).toEqual(txs)
    expect(ui.errors).toEqual([])
    expect(ui.phase(1)).toBe("ready")
    expect(ui.list(2)).toHaveLength(txs.length)
    expect(durable.applied).toEqual(txs)

    await handle.shutdown()
    ports.channel.port1.close()
  })

  it("keeps two contexts on one port apart", async () => {
    const ports = pair()
    const durable = new FakeDurable()
    serveCore(ports.core, () => new FakeCore(durable))
    const handle = connectCarrier(ports.ui)
    const a = handle.open("a")
    const b = handle.open("b")
    const uiA = new RecordingUi(a)
    const uiB = new RecordingUi(b)

    a.post({ kind: "subscribe", sub: 1, query: { kind: "chatWindow", chatId: chat, anchor: "latest" } })
    b.post({ kind: "subscribe", sub: 1, query: { kind: "core" } })
    a.post(send("tx-a", "from a"))
    await until(() => uiA.settled.length === 1)
    await until(() => uiB.phase(1) === "ready")

    expect(uiA.list(1)).toHaveLength(1)
    expect(uiB.list(1)).toBeUndefined()
    expect(uiB.settled).toEqual([])
    expect(uiA.errors).toEqual([])
    expect(uiB.errors).toEqual([])

    await handle.shutdown()
  })

  it("shuts down cleanly: contexts and core closed, port closed, later posts ignored", async () => {
    const ports = pair()
    const durable = new FakeDurable()
    const served = serveCore(ports.core, () => new FakeCore(durable))
    const handle = connectCarrier(ports.ui)
    const endpoint = handle.open("a")
    endpoint.post({ kind: "subscribe", sub: 1, query: { kind: "core" } })
    let exited = false
    handle.onExit(() => {
      exited = true
    })

    await handle.shutdown()
    const core = durable.cores[0]!
    expect(core.closed).toBe(true)
    expect(core.commandsOf("subscribe")).toHaveLength(1)
    expect(core.queries).toEqual([])
    endpoint.post({ kind: "resync" })
    await served.close()
    expect(core.commandsOf("resync")).toEqual([])
    expect(exited).toBe(false)
  })

  it("reports a core that fails to start as an exit", async () => {
    const ports = pair()
    serveCore(ports.core, () => {
      throw new Error("storage unavailable")
    })
    const handle = connectCarrier(ports.ui)
    let reason: string | undefined
    handle.onExit((value) => {
      reason = value
    })
    await until(() => reason !== undefined)
    expect(reason).toBe("storage unavailable")
    ports.channel.port1.close()
  })
})
