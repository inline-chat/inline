import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * An account with a past on a device that never had it: the sidebar shows the
 * account as it is, not how it came to that. The server's history says each
 * chat opened, closed and archived since the account was made.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const CHATS = 30
const OPEN = 5

/** `changes` made to its lists over time; at the end the first `OPEN` chats are open. */
const account = (changes: number, host: ConstructorParameters<typeof ModelHost>[0] = { host: { sessionCatalog: true } }) => {
  const mh = new ModelHost(host)
  running.push(mh)
  mh.model.addUser(2n, "Ava")
  for (let id = 1; id <= CHATS; id += 1) {
    mh.model.addChat({ id: BigInt(id), title: `Chat ${id}`, participants: [2n] })
    mh.model.postMessage({ chatId: BigInt(id), fromId: 2n, text: `m ${id}` })
    mh.model.setOpen(BigInt(id), id <= OPEN)
  }
  for (let change = 0; change < changes; change += 1) {
    const id = BigInt(OPEN + 1 + (change % (CHATS - OPEN)))
    const pass = Math.floor(change / (CHATS - OPEN))
    if (pass % 2 === 0) mh.model.setOpen(id, true)
    else mh.model.setOpen(id, false)
  }
  for (let id = OPEN + 1; id <= CHATS; id += 1) mh.model.setOpen(BigInt(id), false)
  return mh
}

/** Every different sidebar there was from the first connection on. */
const watch = (mh: ModelHost) => {
  const seen: string[] = []
  mh.ui.subscribeTo(2, { kind: "sidebar", mode: "inbox" })
  mh.ui.observe(() => {
    const list = mh.ui.list(2).join(",")
    if (list !== (seen.at(-1) ?? "")) seen.push(list)
  })
  return seen
}

/** Every answer to a call takes this long, as over a real line: with instant ones, pages follow each other before anything is drawn. */
const ANSWER_MS = 300
const slow = (mh: ModelHost) => {
  const { transport } = mh
  mh.endpoint.interceptor = ({ message }) => {
    if (message.body.oneofKind !== "rpcResult") return "deliver"
    setTimeout(() => void transport.deliver(message), ANSWER_MS)
    return "drop"
  }
}

const connect = async (mh: ModelHost) => {
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
  await mh.until(() => mh.ui.core(1)?.connection === "connected", "caught up", 600_000)
  await mh.synced()
}

const calls = (mh: ModelHost, method: string) => {
  let count = 0
  for (const call of asked.get(mh) ?? []) if (call === method) count += 1
  return count
}
const asked = new WeakMap<ModelHost, string[]>()
const record = (mh: ModelHost) => {
  const made: string[] = []
  asked.set(mh, made)
  mh.respond = (_method, input) => {
    made.push(input.oneofKind === "getUpdates" ? `history:${input.getUpdates.bucket?.type.oneofKind}` : (input.oneofKind ?? ""))
    return undefined
  }
}

describe("an account on a new device", () => {
  it("shows its lists as they are, not every state they were in", async () => {
    const mh = account(900)
    record(mh)
    await mh.start({ online: false })
    slow(mh)
    const seen = watch(mh)
    await connect(mh)
    expect(mh.ui.list(2)).toHaveLength(OPEN)
    expect(seen).toHaveLength(1)
    expect(calls(mh, "history:user")).toBe(0)
  })

  it("goes on from there: a change made meanwhile or later is read from the history", async () => {
    const mh = account(300)
    record(mh)
    await mh.start({ online: false })
    watch(mh)
    const list = mh.late("getChats")
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.until(() => list.held(), "the chat list is on its way")
    mh.model.setOpen(20n, true)
    await list.arrive()
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "caught up")
    await mh.synced()
    expect(mh.ui.list(2)).toHaveLength(OPEN + 1)

    await mh.transport.disconnect("away")
    mh.model.setOpen(21n, true)
    mh.model.setOpen(1n, false)
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "connected")
    await mh.synced()
    expect(mh.ui.list(2)).toHaveLength(OPEN + 1)
    expect(calls(mh, "history:user")).toBeGreaterThan(0)
  })

  it("starts the same way again when the first try was cut short", async () => {
    const mh = account(900)
    record(mh)
    await mh.start({ online: false })
    // The list of the session's start is stored, the snapshot is not: closed in between.
    mh.fail = (input) => (input.oneofKind === "getMe" ? 1 : undefined)
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.time.advance(3_000)
    await mh.stop()
    mh.fail = undefined
    await mh.start({ online: false })
    const seen = watch(mh)
    await connect(mh)
    expect(mh.ui.list(2)).toHaveLength(OPEN)
    expect(calls(mh, "history:user")).toBe(0)
    expect(seen.length).toBeLessThanOrEqual(1)
  })

  it("an account without a history is read once, and followed from there", async () => {
    const mh = new ModelHost({ host: { sessionCatalog: true } })
    running.push(mh)
    record(mh)
    await mh.start({ online: false })
    await connect(mh)
    mh.model.addUser(2n, "Ava")
    mh.model.addChat({ id: 1n, title: "First", participants: [2n] })
    mh.model.setOpen(1n, true)
    watch(mh)
    await mh.synced()
    await mh.until(() => mh.ui.list(2).length === 1, "the first chat")
    const before = calls(mh, "getMe")
    await mh.reconnect()
    expect(calls(mh, "getMe")).toBe(before)
  })
})
