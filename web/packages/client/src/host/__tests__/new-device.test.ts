import type { MessageRow, SettingsRow } from "@inline/core-protocol"
import { NotificationSettings_Mode } from "@inline-chat/protocol/core"
import { chatId } from "@inline/ids"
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

const CHAT = 1000n
const shown = (mh: ModelHost) =>
  mh.ui.list(3).flatMap((key) => Number((mh.ui.state.rows.get(key) as MessageRow | undefined)?.messageId ?? 0) || [])

const withChat = (messages: number) => {
  const mh = new ModelHost({ host: { pageSize: 20, sessionCatalog: true } })
  running.push(mh)
  mh.model.addUser(2n, "Ava")
  mh.model.addChat({ id: CHAT, title: "Plans", participants: [2n] })
  mh.model.addChat({ id: 1001n, title: "Other", participants: [2n] })
  for (let n = 1; n <= messages; n += 1) mh.model.postMessage({ chatId: CHAT, fromId: 2n, text: `m ${n}` })
  mh.model.setReadMaxId(CHAT, BigInt(messages))
  mh.model.setOpen(CHAT, true)
  return mh
}

const post = async (mh: ModelHost, text: string) => {
  mh.model.postMessage({ chatId: CHAT, fromId: 2n, text })
  await mh.time.advance(5_000)
  await mh.synced()
}

describe("a chat that is open while the account is read as it is now", () => {
  it.each(["before", "after"])("on a new device, shows what comes next when its last message was deleted %s", async (deleted) => {
    const mh = withChat(30)
    const remove = () => mh.model.deleteMessages(CHAT, [30n])
    if (deleted === "before") remove()
    await mh.start({ online: false })
    slow(mh)
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: chatId(CHAT), anchor: "unread" })
    await connect(mh)
    if (deleted === "after") remove()
    await post(mh, "next")
    await post(mh, "and next")
    expect(shown(mh).slice(-3)).toEqual([29, 31, 32])
  })

  it("after a long time away, shows what comes next, keeps what was read back to, and has the settings of now", async () => {
    const mh = withChat(60)
    mh.model.replayLimit = 200
    let mode = NotificationSettings_Mode.ALL
    mh.respond = (_method, input) =>
      input.oneofKind === "getUserSettings"
        ? { result: { oneofKind: "getUserSettings", getUserSettings: { userSettings: { notificationSettings: { mode } } } } } as never
        : undefined
    await mh.start()
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: chatId(CHAT), anchor: "latest" })
    mh.ui.subscribeTo(4, { kind: "userSettings" })
    await mh.synced()
    mh.ui.post({ kind: "ensure", sub: 3 as never, range: "older" })
    await mh.time.advance(1_000)
    await mh.synced()
    const before = shown(mh)
    expect(before.length).toBeGreaterThan(20)
    const settings = () => (mh.ui.state.rows.get(mh.ui.list(4)[0]!) as SettingsRow | undefined)?.notifications?.mode
    expect(settings()).toBe("all")

    mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
    await mh.time.advance(1_000)
    mode = NotificationSettings_Mode.NONE
    for (let n = 0; n < 300; n += 1) mh.model.setOpen(1001n, n % 2 === 0)
    await connect(mh)
    await mh.time.advance(5_000)
    await mh.synced()
    expect(settings()).toBe("none")
    expect(shown(mh)).toEqual(before)

    mh.model.deleteMessages(CHAT, [60n])
    await mh.synced()
    await post(mh, "next")
    expect(shown(mh)).toEqual([...before.slice(0, -1), 61])
  })
})
