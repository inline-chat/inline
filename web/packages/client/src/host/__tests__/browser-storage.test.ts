import { readFile } from "node:fs/promises"
import { chatId, dialogId, userId, type UserID } from "@inline/ids"
import type { Intent } from "@inline/core-protocol"
import { Log, LogRingBuffer } from "@inline/log"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { DbModel } from "../../database/models"
import { FakeOpfs } from "./fake-opfs"

/**
 * The host on the browser's own storage path: the SQLite build and SAH-pool
 * VFS the app ships (Node's build has no pool), over an OPFS that can refuse,
 * fill up or fail. What a failed write becomes is decided by that code, so
 * nothing here injects an error already named for the core.
 */
vi.mock("@sqlite.org/sqlite-wasm", async () => {
  const dist = new URL("../../../node_modules/@sqlite.org/sqlite-wasm/dist/", import.meta.url)
  const { default: initialize } = (await import(/* @vite-ignore */ new URL("index.mjs", dist).href)) as {
    default: (module: object) => Promise<unknown>
  }
  return { default: async () => initialize({ wasmBinary: await readFile(new URL("sqlite3.wasm", dist)) }) }
})

const self = userId(1) as UserID
const thread = chatId(10)
let fs: FakeOpfs
let stops: Array<() => Promise<unknown>> = []

// Each test loads the host's modules afresh, and the first one compiles them.
vi.setConfig({ testTimeout: 30_000 })

beforeEach(() => {
  // A new worker: what it decided about OPFS and its pools starts over.
  vi.resetModules()
  vi.spyOn(console, "error").mockImplementation(() => undefined)
  vi.spyOn(console, "warn").mockImplementation(() => undefined)
  fs = new FakeOpfs()
  fs.install()
})
afterEach(async () => {
  fs.grow = undefined
  fs.write = undefined
  fs.short = false
  fs.refusePool = undefined
  for (const stop of stops.splice(0)) await stop()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const start = async (logs = new LogRingBuffer(100)) => {
  const { CoreHost, eraseOpfsHostStorage, openOpfsHostStorage } = await import("../index")
  const { TestContext, ScriptedTransport } = await import("./fixtures")
  const { DbObjectKind } = await import("../../database/models")
  const host = new CoreHost({
    buildId: "test",
    sessionCatalog: false,
    eraseStorage: eraseOpfsHostStorage,
    openStorage: async (id) => {
      const storage = await openOpfsHostStorage(id)
      await storage.store.write([
        { type: "put", object: { kind: DbObjectKind.User, id: self, firstName: "Me" } },
        { type: "put", object: { kind: DbObjectKind.Chat, id: thread, title: "Design", date: 1 } },
        { type: "put", object: { kind: DbObjectKind.Dialog, id: dialogId(-10), chatId: thread, open: true } as DbModel },
      ])
      return storage
    },
    createTransport: () => new ScriptedTransport(),
    logger: new Log("Test", { sink: false, recordSinks: [logs] }),
  })
  stops.push(() => host.shutdown())
  const ui = new TestContext(host.openContext())
  ui.subscribeTo(1, { kind: "core" })
  ui.post({ kind: "session", action: "start", session: { userId: self, token: "1:token" } } as never)
  await ui.until(() => ["ready", "failed"].includes(ui.core(1)?.phase ?? ""), "started")
  const send = async (tx: string) => {
    ui.post({
      kind: "intent",
      tx,
      intent: { kind: "sendText", chatId: thread, clientKey: String(tx.length + 5), text: "long ".repeat(40_000), date: 1 },
    })
    await ui.until(() => ui.result(tx) != null, tx)
    return ui.settled.find((result) => result.tx === tx)
  }
  const run = async (tx: string, intent: Intent) => {
    ui.post({ kind: "intent", tx, intent })
    await ui.until(() => ui.result(tx) != null, tx)
    return ui.settled.find((result) => result.tx === tx)
  }
  return { host, ui, send, run }
}

/** The worker ends and another starts on the same files. */
const nextWorker = async () => {
  for (const stop of stops.splice(0)) await stop()
  vi.resetModules()
}

const signOut = async (ui: Awaited<ReturnType<typeof start>>["ui"]) => {
  ui.post({ kind: "session", action: "signOut" })
  await ui.until(() => ui.core(1)?.phase === "signedOut", "signed out")
  return ui.core(1)?.erased
}

const refusal = (name: string) => new DOMException("refused", name)

describe("OPFS refused by the browser", () => {
  for (const name of ["SecurityError", "NotAllowedError"]) {
    it(`${name}: starts in memory and says storage is not kept; media works; a sign-out never claims the erase completed`, async () => {
      fs.refuse = refusal(name)
      const { ui } = await start()
      expect(ui.core(1)).toMatchObject({ phase: "ready", storage: "memory" })
      ui.post({
        kind: "intent",
        tx: "attach",
        intent: {
          kind: "attachFile",
          attachmentId: "d".repeat(24),
          file: new Blob(["plans"], { type: "application/pdf" }),
          fileName: "plans.pdf",
          mimeType: "application/pdf",
        },
      })
      await ui.until(() => ui.result("attach", "confirmed") != null, "attached")
      ui.post({ kind: "session", action: "signOut" })
      await ui.until(() => ui.core(1)?.phase === "signedOut", "signed out")
      expect(ui.core(1)?.erased).toBe("failed")
    })
  }

  it("any other error still stops the start: an erase may be pending", async () => {
    fs.refuse = refusal("UnknownError")
    const { ui } = await start()
    expect(ui.core(1)).toMatchObject({
      phase: "failed",
      failure: "The data of an earlier session could not be erased",
    })
  })

  it("a refusal that passes does not open the replica behind a marker nobody could read", async () => {
    fs.refuse = refusal("SecurityError")
    const { defaultByteStore } = await import("../erase")
    expect(await defaultByteStore().stat("accounts/u1/erase-pending")).toBeUndefined()
    fs.refuse = undefined
    const { ui } = await start()
    expect(ui.core(1)).toMatchObject({ phase: "ready", storage: "memory" })
    expect(fs.root.children.size).toBe(0)
  })

  it("a refusal after OPFS has answered is an error, not a switch to memory", async () => {
    const { defaultByteStore } = await import("../erase")
    const store = defaultByteStore()
    await store.write("accounts/u1/erase-pending", new Uint8Array([1]))
    fs.refuse = refusal("SecurityError")
    await expect(store.stat("accounts/u1/erase-pending")).rejects.toMatchObject({ name: "SecurityError" })
  })
})

describe("OPFS answers the marker check, then refuses the pool", () => {
  const marked = async () => {
    const { defaultByteStore } = await import("../erase")
    return (await defaultByteStore().stat("accounts/u1/erase-pending")) != null
  }
  /** An earlier worker kept a message on disk. */
  const keepMessage = async () => {
    const { send } = await start()
    expect((await send("kept"))?.status).toBe("accepted")
    expect(fs.holds("long long long")).toBe(true)
    await nextWorker()
  }

  it("refused: runs in memory, the sign-out says the erase failed, and a later start finishes it", async () => {
    await keepMessage()
    fs.refusePool = refusal("NotAllowedError")
    const first = await start()
    expect(first.ui.core(1)).toMatchObject({ phase: "ready", storage: "memory" })
    expect(await signOut(first.ui)).toBe("failed")
    expect(fs.holds("long long long")).toBe(true)
    expect(await marked()).toBe(true)

    // Still refused: the marker is not cleared over data that is still there.
    await nextWorker()
    const second = await start()
    expect(second.ui.core(1)).toMatchObject({ phase: "failed" })
    expect(await marked()).toBe(true)

    await nextWorker()
    fs.refusePool = undefined
    const third = await start()
    expect(third.ui.core(1)).toMatchObject({ phase: "ready", storage: "persistent" })
    expect(fs.holds("long long long")).toBe(false)
    expect(await marked()).toBe(false)
  })

  it("refused only for a while: the sign-out erases what an earlier worker kept", async () => {
    await keepMessage()
    fs.refusePool = refusal("NotAllowedError")
    const { ui } = await start()
    fs.refusePool = undefined
    expect(await signOut(ui)).toBe("complete")
    expect(fs.holds("long long long")).toBe(false)
  })

  it("failed: the replica never opened, and the sign-out says the erase failed", async () => {
    await keepMessage()
    fs.refusePool = refusal("UnknownError")
    const { ui } = await start()
    expect(ui.core(1)).toMatchObject({ phase: "failed", failure: "The local database could not be opened" })
    expect(await signOut(ui)).toBe("failed")
    expect(fs.holds("long long long")).toBe(true)
    expect(await marked()).toBe(true)
  })
})

describe("a replica that cannot be read", () => {
  it("says so, and starts over still signed in when asked to", async () => {
    const { send } = await start()
    expect((await send("kept"))?.status).toBe("accepted")
    await nextWorker()
    // The first 4096 bytes of a pool file are the pool's own.
    for (const directory of fs.directories()) {
      for (const file of directory.children.values()) {
        if ("bytes" in file) file.bytes.fill(7, 4096)
      }
    }
    const logs = new LogRingBuffer(100)
    const { ui } = await start(logs)
    expect(ui.core(1)).toMatchObject({ phase: "failed", damaged: true, failure: "The local database could not be opened" })
    // SQLITE_NOTADB
    expect(logs.snapshot().find((record) => record.event === "session.start.failed")?.fields).toMatchObject({ outdated: false, damaged: true, busy: false, code: 26 })
    ui.post({ kind: "session", action: "resetData" })
    await ui.until(() => ui.core(1)?.phase === "ready", "ready again")
    expect(ui.core(1)).toMatchObject({ storage: "persistent", userId: self })
    expect(ui.core(1)?.damaged).toBeUndefined()
    expect(fs.holds("long long long")).toBe(false)
  })

  it("starts over on a full disk too, where the erase cannot be marked first", async () => {
    const { send } = await start()
    expect((await send("kept"))?.status).toBe("accepted")
    await nextWorker()
    for (const directory of fs.directories()) {
      for (const file of directory.children.values()) {
        if ("bytes" in file) file.bytes.fill(7, 4096)
      }
    }
    const { ui } = await start()
    expect(ui.core(1)).toMatchObject({ phase: "failed", damaged: true })
    // This worker's own copy of the module (`nextWorker`).
    const { OpfsByteStore } = await import("../../media/store/opfs-byte-store")
    const full = vi.spyOn(OpfsByteStore.prototype, "write").mockRejectedValueOnce(new DOMException("full", "QuotaExceededError"))
    ui.post({ kind: "session", action: "resetData" })
    await ui.until(() => ui.core(1)?.phase === "ready", "ready again")
    expect(full).toHaveBeenCalled()
    expect(fs.holds("long long long")).toBe(false)
    full.mockRestore()
  })

  it("a pool that does not open is not called damaged, and nothing is erased then", async () => {
    const { send } = await start()
    expect((await send("kept"))?.status).toBe("accepted")
    await nextWorker()
    fs.refusePool = refusal("UnknownError")
    const { ui } = await start()
    expect(ui.core(1)?.damaged).toBeUndefined()
    fs.refusePool = undefined
    ui.post({ kind: "session", action: "resetData" })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ui.core(1)?.phase).toBe("failed")
    expect(fs.holds("long long long")).toBe(true)
  })
})

describe("a write the disk refuses, through the SAH-pool VFS", () => {
  it("quota: the send is rejected as storageFull, the status shows, and both clear when space returns", async () => {
    const { ui, send } = await start()
    expect(ui.core(1)).toMatchObject({ phase: "ready", storage: "persistent" })
    fs.grow = () => {
      throw new DOMException("full", "QuotaExceededError")
    }
    expect(await send("full")).toEqual({ tx: "full", status: "rejected", reason: "storageFull" })
    await ui.until(() => ui.core(1)?.storage === "full", "storage full")
    fs.grow = undefined
    expect((await send("again"))?.status).toBe("accepted")
    await ui.until(() => ui.core(1)?.storage === "persistent", "storage back")
  })

  it("a short write with the quota used up is storageFull too", async () => {
    const { send } = await start()
    fs.short = true
    fs.estimate = { usage: 999_999, quota: 1_000_000 }
    expect(await send("short")).toEqual({ tx: "short", status: "rejected", reason: "storageFull" })
  })

  it("any other I/O error is unavailable (retryable), never invalid, and storage is not called full", async () => {
    const { ui, send } = await start()
    fs.grow = () => {
      throw new DOMException("gone", "InvalidStateError")
    }
    expect(await send("io")).toEqual({ tx: "io", status: "rejected", reason: "unavailable" })
    expect(ui.core(1)?.storage).toBe("persistent")
  })

  const others: Array<[string, Intent]> = [
    ["a setting kept as a host record", { kind: "setDialogArchived", chatId: thread, archived: true }],
    ["a setting kept in the outbox", { kind: "setDialogPinned", chatId: thread, pinned: true }],
    ["a participant change", { kind: "addChatParticipants", chatId: thread, userIds: [userId(2)] }],
  ]
  for (const [name, intent] of others) {
    it(`${name}: an I/O error is unavailable, a full disk storageFull`, async () => {
      const { run } = await start()
      fs.write = () => {
        throw new DOMException("gone", "InvalidStateError")
      }
      expect(await run("io", intent)).toEqual({ tx: "io", status: "rejected", reason: "unavailable" })
      fs.write = () => {
        throw new DOMException("full", "QuotaExceededError")
      }
      expect(await run("full", intent)).toEqual({ tx: "full", status: "rejected", reason: "storageFull" })
    })
  }

  it("SQLITE_FULL from SQLite itself is a full disk", async () => {
    const { createSqliteMemoryPersistenceStore } = await import("../../database/sqlite/openers")
    const { DbObjectKind } = await import("../../database/models")
    const store = createSqliteMemoryPersistenceStore()
    const db = await store.database()
    db.exec(`PRAGMA max_page_count = ${Number(db.selectValue("PRAGMA page_count"))}`)
    const write = store.write([
      { type: "put", object: { kind: DbObjectKind.User, id: self, firstName: "x".repeat(200_000) } },
    ])
    await expect(write).rejects.toMatchObject({ name: "QuotaExceededError", cause: { resultCode: 13 } })
    await store.close()
  })
})
