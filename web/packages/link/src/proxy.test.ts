import type { Command, CoreEndpoint, CoreMessage, CoreMessageListener, Intent, Patch } from "@inline/core-protocol"
import { CoreProxy } from "@inline/link"
import { FakeCore, FakeDurable, RecordingUi } from "@inline/link/testing"
import { describe, expect, it } from "vitest"

type ChatId = Extract<Intent, { kind: "sendText" }>["chatId"]
const chat = "5" as ChatId
const windowQuery = { kind: "chatWindow", chatId: chat, anchor: "latest" } as const

const send = (tx: string): Command => ({
  kind: "intent",
  tx,
  intent: { kind: "sendText", chatId: chat, clientKey: tx, text: tx },
})

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

/** The far side of a route, driven by the test. */
class ScriptedRoute implements CoreEndpoint {
  readonly posted: Command[] = []
  private readonly listeners = new Set<CoreMessageListener>()
  closed = false
  post(command: Command) {
    this.posted.push(command)
  }
  subscribe(listener: CoreMessageListener) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  close() {
    this.closed = true
  }
  emit(message: CoreMessage) {
    for (const listener of Array.from(this.listeners)) listener(message)
  }
  patch(base: number, body: Partial<Patch> = {}) {
    this.emit({
      kind: "patch",
      patch: { base, revision: base + 1, rows: [], lists: [], resources: [], settled: [], ...body },
    })
  }
}

const proxy = () => new CoreProxy({ buildId: "build-1" })

describe("proxy", () => {
  it("withholds a patch whose base is not the last revision, resyncs, and delivers the snapshot", () => {
    const p = proxy()
    const ui = new RecordingUi(p)
    const route = new ScriptedRoute()
    p.attach(route)
    p.post({ kind: "subscribe", sub: 1, query: windowQuery })

    route.patch(0, { lists: [{ sub: 1, op: "replace", keys: [] }] })
    route.patch(1)
    route.patch(3, { settled: [{ tx: "t1", status: "accepted" }] }) // revision 2 was lost
    expect(route.posted.filter((command) => command.kind === "resync")).toHaveLength(1)
    route.patch(4) // still withheld
    expect(ui.messages).toHaveLength(1)

    route.emit({
      kind: "snapshot",
      snapshot: {
        revision: 5,
        rows: [],
        lists: [{ sub: 1, keys: ["message:5:1"] }],
        resources: [],
        settled: [{ tx: "t1", status: "accepted" }],
      },
    })
    route.patch(5, { lists: [{ sub: 1, op: "splice", index: 1, remove: 0, insert: ["message:5:2"] }] })

    expect(ui.errors).toEqual([])
    expect(ui.snapshots).toBe(1)
    expect(ui.list(1)).toEqual(["message:5:1", "message:5:2"])
    // The result inside the withheld patch arrives with the snapshot.
    expect(ui.settledFor("t1")).toEqual(["accepted"])
    expect(p.pendingIntents()).toEqual([])
  })

  it("replays subscriptions, resyncs and re-sends unaccepted intents on a new route", async () => {
    const durable = new FakeDurable()
    const first = new FakeCore(durable)
    const p = proxy()
    const ui = new RecordingUi(p)
    p.attach(first.open())
    p.post({ kind: "subscribe", sub: 1, query: { kind: "core" } })
    p.post({ kind: "subscribe", sub: 2, query: windowQuery })
    p.post({ kind: "signal", signal: { kind: "online", online: true } })
    p.post({ kind: "signal", signal: { kind: "pushWhenHidden", on: true } })
    p.post(send("t1"))
    await flush()
    expect(ui.settledFor("t1")).toEqual(["accepted"])

    // The core goes away. Commands posted meanwhile wait.
    p.detach()
    first.close()
    p.post(send("t2"))
    p.post({ kind: "subscribe", sub: 3, query: { kind: "core" } })
    p.post({ kind: "unsubscribe", sub: 3 })
    expect(p.pendingIntents()).toEqual(["t2"])

    const secondCore = new FakeCore(durable)
    p.attach(secondCore.open())
    await flush()

    expect(secondCore.received.map((command) => command.kind)).toEqual([
      "signal",
      "signal",
      "subscribe",
      "subscribe",
      "resync",
      "intent",
    ])
    expect(secondCore.commandsOf("intent").map((command) => command.tx)).toEqual(["t2"])
    expect(ui.errors).toEqual([])
    expect(ui.snapshots).toBe(1)
    expect(ui.phase(1)).toBe("ready")
    expect(ui.list(2)).toHaveLength(2)
    expect(ui.settledFor("t2")).toEqual(["accepted"])
    expect(durable.applied).toEqual(["t1", "t2"])
  })

  it("applies an intent once when the old core committed it but its result was lost", async () => {
    const durable = new FakeDurable()
    const firstCore = new FakeCore(durable)
    const p = proxy()
    const ui = new RecordingUi(p)
    p.attach(firstCore.open())
    p.post({ kind: "subscribe", sub: 1, query: windowQuery })
    await flush()
    // The core commits, then dies before its result is delivered.
    firstCore.mute()
    p.post(send("t1"))
    await flush()
    firstCore.kill()
    expect(durable.applied).toEqual(["t1"])
    expect(ui.settledFor("t1")).toEqual([])
    p.detach()

    const secondCore = new FakeCore(durable)
    p.attach(secondCore.open())
    await flush()

    expect(secondCore.commandsOf("intent")).toHaveLength(1)
    expect(durable.applied).toEqual(["t1"])
    expect(ui.settledFor("t1")).toEqual(["accepted"])
    expect(ui.list(1)).toHaveLength(1)
    expect(p.pendingIntents()).toEqual([])
  })

  it("says that nobody knows about an edit that went with its core, and does not send it again", async () => {
    const p = proxy()
    const ui = new RecordingUi(p)
    const first = new ScriptedRoute()
    p.attach(first)
    p.post({ kind: "subscribe", sub: 1, query: { kind: "core" } })
    p.post({ kind: "intent", tx: "edit", intent: { kind: "editText", chatId: "7", messageId: "1", text: "x" } as never })
    p.post(send("kept"))
    first.patch(0, { settled: [{ tx: "edit", status: "accepted" }, { tx: "kept", status: "accepted" }] })
    p.detach()
    const second = new FakeCore(new FakeDurable())
    p.attach(second.open())
    await flush()
    expect(ui.settledFor("edit")).toEqual(["accepted", "uncertain"])
    expect(ui.settledFor("kept")).toEqual(["accepted"])
    expect(second.commandsOf("intent")).toEqual([])
    expect(ui.errors).toEqual([])
  })

  it("follows an edit that still waits for a connection into the next core, also when that one takes time to start", () => {
    const p = proxy()
    const ui = new RecordingUi(p)
    const first = new ScriptedRoute()
    p.attach(first)
    p.post({ kind: "subscribe", sub: 1, query: { kind: "core" } })
    for (const tx of ["kept", "gone"]) {
      p.post({ kind: "intent", tx, intent: { kind: "editText", chatId: "7", messageId: "1", text: "x" } as never })
    }
    first.patch(0, { settled: ["kept", "gone"].map((tx) => ({ tx, status: "accepted" })) })
    p.detach()

    const core = (phase: "starting" | "ready") =>
      [{ sub: 1, value: { kind: "core", phase, connection: "idle", storage: "persistent", buildId: "build-1" } as const }]
    const second = new ScriptedRoute()
    p.attach(second)
    // A core's first message comes before it has heard what is asked of it.
    second.emit({ kind: "snapshot", snapshot: { revision: 1, rows: [], lists: [], resources: [] } })
    expect([ui.settledFor("kept"), ui.settledFor("gone")]).toEqual([["accepted"], ["accepted"]])
    second.patch(1, { resources: core("starting") })
    second.patch(2, { settled: [{ tx: "kept", status: "accepted" }] })
    second.patch(3, { resources: core("ready") })
    expect([ui.settledFor("kept"), ui.settledFor("gone")]).toEqual([["accepted"], ["accepted", "uncertain"]])
    second.patch(4, { settled: [{ tx: "kept", status: "confirmed" }] })
    expect(ui.settledFor("kept")).toEqual(["accepted", "confirmed"])
  })

  it("routes trimWindow only while attached and never replays it", () => {
    const p = proxy()
    const first = new ScriptedRoute()
    p.attach(first)
    p.post({ kind: "subscribe", sub: 1, query: windowQuery })
    const trim: Command = { kind: "trimWindow", sub: 1, keep: { from: "1", to: "9" } as never }
    p.post(trim)
    expect(first.posted.at(-1)).toEqual(trim)
    p.detach()
    p.post(trim)
    const second = new ScriptedRoute()
    p.attach(second)
    expect(second.posted.some((command) => command.kind === "trimWindow")).toBe(false)
  })

  it("opens a chat window on the next core where its reader is", () => {
    const p = proxy()
    const around = { kind: "chatWindow", chatId: chat, anchor: { around: "7" as never } } as const
    for (const sub of [1, 2]) p.post({ kind: "subscribe", sub, query: windowQuery })
    p.post({ kind: "subscribe", sub: 3, query: around })
    const windows = () => {
      const route = new ScriptedRoute()
      p.attach(route)
      return route.posted.flatMap((command) => (command.kind === "subscribe" && command.query.kind === "chatWindow" ? [command.query.anchor] : []))
    }
    expect(windows()).toEqual(["latest", "latest", { around: "7" }])
    p.post({ kind: "readingAt", sub: 1, messageId: "40" as never })
    p.post({ kind: "readingAt", sub: 3 })
    expect(windows()).toEqual([{ around: "40" }, "latest", "latest"])
  })

  it("reports a core that cannot start on core subscriptions, and clears it when one attaches", () => {
    const p = proxy()
    const ui = new RecordingUi(p)
    p.post({ kind: "subscribe", sub: 1, query: { kind: "core" } })
    p.post({ kind: "subscribe", sub: 2, query: windowQuery })
    p.reportFailure("Inline could not start in this tab.")
    p.reportFailure("Inline could not start in this tab.")
    expect(ui.phase(1)).toBe("failed")
    expect(ui.resources.get(1)).toMatchObject({ failure: "Inline could not start in this tab." })
    expect(ui.resources.get(2)).toBeUndefined()
    expect(ui.messages).toHaveLength(1)
    // A core subscription made while failed sees the failure at once.
    p.post({ kind: "subscribe", sub: 3, query: { kind: "core" } })
    expect(ui.phase(3)).toBe("failed")

    const route = new ScriptedRoute()
    p.attach(route)
    route.patch(0, {
      resources: [
        { sub: 1, value: { kind: "core", phase: "ready", connection: "connected", storage: "persistent", buildId: "b" } },
      ],
    })
    expect(ui.phase(1)).toBe("ready")
    expect(ui.resources.get(1)).not.toHaveProperty("failure")
    expect(ui.errors).toEqual([])
  })

  it("shows each status of a tx once, and never an older one after a newer one", () => {
    const p = proxy()
    const ui = new RecordingUi(p)
    const route = new ScriptedRoute()
    p.attach(route)
    p.post(send("t1"))
    route.patch(0, { settled: [{ tx: "t1", status: "accepted" }] })
    route.patch(1, { settled: [{ tx: "t1", status: "accepted" }] })
    route.patch(2, { settled: [{ tx: "t1", status: "confirmed" }] })
    route.patch(3, { settled: [{ tx: "t1", status: "accepted" }] })
    expect(ui.settledFor("t1")).toEqual(["accepted", "confirmed"])
    expect(ui.errors).toEqual([])
  })

  it("reports superseded on core subscriptions and then stops", () => {
    const p = proxy()
    const ui = new RecordingUi(p)
    const route = new ScriptedRoute()
    p.attach(route)
    p.post({ kind: "subscribe", sub: 4, query: { kind: "core" } })
    route.patch(0, {
      resources: [
        {
          sub: 4,
          value: { kind: "core", phase: "ready", connection: "connected", storage: "persistent", buildId: "build-1" },
        },
      ],
    })
    p.supersede()
    expect(ui.phase(4)).toBe("superseded")
    expect(ui.resources.get(4)).toMatchObject({ connection: "connected" })
    expect(route.closed).toBe(true)
    p.post(send("t9"))
    expect(route.posted.some((command) => command.kind === "intent")).toBe(false)
    expect(ui.errors).toEqual([])
  })
})
