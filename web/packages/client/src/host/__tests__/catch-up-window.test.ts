/**
 * An open chat after time away: every message missed is in the list, or the
 * list says there is more to load. Never the newest one directly under the
 * old ones (core.md invariant 5).
 */
import { Method } from "@inline-chat/protocol/core"
import { type MessageRow, newClientKey } from "@inline/core-protocol"
import { chatId as makeChatId, messageId as makeMessageId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind } from "../../database/models"
import { ModelHost } from "./model-host"

const CHAT = 1000n
const chat = makeChatId(CHAT)

let mh: ModelHost | undefined
afterEach(async () => {
  await mh?.dispose()
  mh = undefined
})

const open = async (options: { readMaxId?: bigint; anchor?: "latest" | "unread" } = {}) => {
  const { readMaxId = 60n, anchor = "latest" } = options
  mh = new ModelHost({ host: { pageSize: 20 } })
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: CHAT, title: "Plans", participants: [2n] })
  for (let i = 1; i <= 60; i += 1) mh.model.postMessage({ chatId: CHAT, fromId: 2n, text: `m${i}` })
  mh.model.setReadMaxId(CHAT, readMaxId)
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor })
  await mh.until(() => (mh!.ui.window(2) as { atLatest?: boolean } | undefined)?.atLatest === true, "at latest")
  await mh.synced()
  return mh
}

/** The server IDs in the list, in order. A message sent here keeps its own key, so the IDs come from the rows. */
const shown = (host: ModelHost) =>
  host.ui.list(2).map((key) => Number((host.ui.state.rows.get(key) as MessageRow).messageId ?? 0)).filter((id) => id > 0)

/** Neighbours in the list with numbers missing between them. */
const gaps = (ids: number[]) => ids.slice(1).flatMap((id, index) => (id === ids[index]! + 1 ? [] : [[ids[index]!, id]]))

describe("a chat opened at its unread line", () => {
  it.each([1, 5, 9])("shows what arrives next when its %i unread reach the end of the chat", async (unread) => {
    const host = await open({ readMaxId: BigInt(60 - unread), anchor: "unread" })
    const before = shown(host)
    expect(before.at(-1)).toBe(60)
    expect(host.ui.window(2)).toMatchObject({ atLatest: true, hasNewer: false })
    for (let i = 0; i < 3; i += 1) {
      host.model.postMessage({ chatId: CHAT, fromId: 2n, text: `live ${i}` })
      await host.synced()
    }
    expect(shown(host)).toEqual([...before, 61, 62, 63])
  })

  it("stays where it is while there is more to load below, then shows what arrives once it reached the end", async () => {
    mh = new ModelHost({ host: { pageSize: 20 } })
    const host = mh
    host.model.addUser(2n, "Ada")
    host.model.addChat({ id: CHAT, title: "Plans", participants: [2n] })
    for (let i = 1; i <= 60; i += 1) host.model.postMessage({ chatId: CHAT, fromId: 2n, text: `m${i}` })
    host.model.setReadMaxId(CHAT, 20n)
    await host.seedDisk()
    await host.start()
    host.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "unread" })
    await host.until(() => shown(host).length > 0, "open")
    await host.synced()
    const before = shown(host)
    host.model.postMessage({ chatId: CHAT, fromId: 2n, text: "live" })
    await host.synced()
    expect(shown(host)).toEqual(before)
    expect(host.ui.window(2)).toMatchObject({ atLatest: false, hasNewer: true })
    for (let step = 0; step < 10 && !(host.ui.window(2) as { atLatest?: boolean }).atLatest; step += 1) {
      host.ui.post({ kind: "ensure", sub: 2, range: "newer" })
      await host.synced()
    }
    host.model.postMessage({ chatId: CHAT, fromId: 2n, text: "next" })
    await host.synced()
    expect(shown(host)).toEqual(Array.from({ length: 62 - before[0]! + 1 }, (_, index) => before[0]! + index))
  })
})

describe("an open chat after time away", () => {
  describe.each([1, 5, 20, 60, 130])("%i messages missed", (missed) => {
    it.each([
      ["nothing else arrives first", false],
      ["the chat list's newest message arrives first", true],
    ])("shows them with no gap when %s", async (_label, listFirst) => {
      const host = await open()
      await host.transport.disconnect()
      await host.until(() => host.ui.core(1)?.connection !== "connected", "offline")
      for (let i = 0; i < missed; i += 1) host.model.postMessage({ chatId: CHAT, fromId: 2n, text: `missed ${i}` })
      const newest = 60 + missed
      if (listFirst) {
        // As a chat list read at connect leaves it: the chat names a newest message the window does not have.
        const { db } = (host.host as unknown as { account: { db: import("../../database").Db } }).account
        const row = db.get(db.ref(DbObjectKind.Chat, chat))!
        await host.settleUntil(db.commit(() => db.update({ ...row, lastMsgId: makeMessageId(newest) })))
      }
      await host.until(() => host.ui.core(1)?.connection === "connected", "online again")
      await host.synced()
      for (let step = 0; step < 20; step += 1) {
        const window = host.ui.window(2) as { atLatest?: boolean; hasNewer?: boolean }
        if (window.atLatest) break
        host.ui.post({ kind: "ensure", sub: 2, range: "newer" })
        await host.synced()
      }
      const ids = shown(host)
      expect({ gaps: gaps(ids), newest: ids.at(-1), window: host.ui.window(2) }).toMatchObject({
        gaps: [],
        newest,
        window: { atLatest: true, hasNewer: false },
      })
    })
  })

  const away = async (host: ModelHost, meanwhile: () => void) => {
    await host.transport.disconnect()
    await host.until(() => host.ui.core(1)?.connection !== "connected", "offline")
    meanwhile()
    await host.until(() => host.ui.core(1)?.connection === "connected", "online again")
    await host.synced()
  }
  const post = (host: ModelHost, count: number) => {
    for (let i = 0; i < count; i += 1) host.model.postMessage({ chatId: CHAT, fromId: 2n, text: `missed ${i}` })
  }
  const toTheEnd = async (host: ModelHost) => {
    for (let step = 0; step < 20; step += 1) {
      if ((host.ui.window(2) as { atLatest?: boolean }).atLatest) return
      host.ui.post({ kind: "ensure", sub: 2, range: "newer" })
      await host.synced()
    }
  }
  const coverage = (host: ModelHost) =>
    (host.host as unknown as { account: { db: import("../../database").Db } }).account.db.historyCoverage(chat)
  const existing = (host: ModelHost, from: number) =>
    [...host.model.chats.get(CHAT)!.messages.keys()].map(Number).filter((id) => id >= from).sort((a, b) => a - b)

  it.each([
    ["the first one missed", [61]],
    ["the last one known and the first missed", [60, 61]],
    ["some in the middle", [70, 71, 90]],
    ["the newest", [119, 120]],
  ])("shows the rest when %s was deleted meanwhile, and nothing stays missing", async (_label, deleted) => {
    const host = await open()
    await away(host, () => {
      post(host, 60)
      host.model.deleteMessages(CHAT, deleted.map(BigInt))
    })
    await toTheEnd(host)
    const ids = shown(host)
    expect(ids).toEqual(existing(host, ids[0]!))
    expect(coverage(host).at(-1)![0]).toBeLessThanOrEqual(BigInt(ids[0]!))
    expect(host.ui.window(2)).toMatchObject({ atLatest: true, hasNewer: false })
  })

  it("keeps the reader's place when too much was missed to replay, and loads the rest in order", async () => {
    const host = await open()
    host.model.replayLimit = 30
    const before = shown(host)
    await away(host, () => post(host, 230))
    expect(shown(host)).toEqual(before)
    expect(host.ui.window(2)).toMatchObject({ atLatest: false, hasNewer: true })
    expect(gaps(shown(host))).toEqual([])
    await toTheEnd(host)
    expect(shown(host)).toEqual(existing(host, before[0]!))
  })

  it.each([50, 51, 60, 130, 199])("takes in all %i missed at once when one page of the reload does not reach back to the list", async (missed) => {
    const host = await open()
    host.model.replayLimit = 0
    const before = shown(host)
    const seen = new Set<number>()
    const asked = () => host.model.rpcLog.filter((call) => call.method === Method.GET_CHAT_HISTORY).length
    const sent = asked()
    await host.transport.disconnect()
    await host.until(() => host.ui.core(1)?.connection !== "connected", "offline")
    post(host, missed)
    await host.until(() => {
      seen.add(shown(host).length)
      return shown(host).at(-1) === 60 + missed
    }, "all there")
    await host.synced()
    expect(shown(host)).toEqual([...before, ...Array.from({ length: missed }, (_, index) => 61 + index)])
    expect(host.ui.window(2)).toMatchObject({ atLatest: true, hasNewer: false })
    // In one step, and with no more pages than it takes.
    expect([...seen]).toEqual([before.length, before.length + missed])
    expect(asked() - sent).toBeLessThanOrEqual(Math.floor(missed / 50) + 1)
  })

  it("asks for one page only when the chat it reloads is not open", async () => {
    const host = await open()
    host.model.replayLimit = 0
    host.ui.post({ kind: "unsubscribe", sub: 2 })
    await host.synced()
    const asked = () => host.model.rpcLog.filter((call) => call.method === Method.GET_CHAT_HISTORY).length
    const sent = asked()
    await away(host, () => post(host, 130))
    expect(asked() - sent).toBeLessThanOrEqual(1)
  })

  it.each([1, 5, 19])("takes in all %i missed when the chat is reloaded instead of replayed, with nothing pressed", async (missed) => {
    // The first event of a chat this device never synced, or one too far behind: the server sends its latest page instead.
    const host = await open()
    host.model.replayLimit = 0
    const before = shown(host)
    await away(host, () => post(host, missed))
    expect(shown(host)).toEqual([...before, ...Array.from({ length: missed }, (_, index) => 61 + index)])
    expect(host.ui.window(2)).toMatchObject({ atLatest: true, hasNewer: false })
  })

  it("takes in a message whose number is far past the last one once the reload proves nothing is between", async () => {
    const host = await open()
    host.model.replayLimit = 0
    host.model.chats.get(CHAT)!.nextMessageId = 5_000n
    const before = shown(host)
    post(host, 1)
    await host.synced()
    expect(shown(host)).toEqual([...before, 5_000])
  })

  it.each([
    ["while still away", true],
    ["right after coming back", false],
  ])("a message sent %s ends the list, with the missed ones before it", async (_label, early) => {
    const host = await open()
    await host.transport.disconnect()
    await host.until(() => host.ui.core(1)?.connection !== "connected", "offline")
    post(host, 60)
    const send = () => {
      host.intent("s", { kind: "sendText", chatId: chat, clientKey: newClientKey(), text: "back" })
      host.ui.post({ kind: "ensure", sub: 2, range: "latest" })
    }
    if (early) send()
    await host.until(() => host.ui.core(1)?.connection === "connected", "online again")
    if (!early) send()
    expect((await host.final("s")).status).toBe("confirmed")
    await host.synced()
    await toTheEnd(host)
    const ids = shown(host)
    expect(ids).toEqual(existing(host, ids[0]!))
    expect(ids.at(-1)).toBe(121)
  })

  it("a message sent while away does not hide a hole when the chat is reloaded instead of replayed", async () => {
    const host = await open()
    host.model.replayLimit = 30
    await host.transport.disconnect()
    await host.until(() => host.ui.core(1)?.connection !== "connected", "offline")
    post(host, 130)
    host.intent("s", { kind: "sendText", chatId: chat, clientKey: newClientKey(), text: "back" })
    host.ui.post({ kind: "ensure", sub: 2, range: "latest" })
    await host.until(() => host.ui.core(1)?.connection === "connected", "online again")
    expect((await host.final("s")).status).toBe("confirmed")
    await host.synced()
    const ids = shown(host)
    expect(ids.at(-1)).toBe(191)
    expect(gaps(ids)).toEqual([])
    expect(host.ui.window(2)).toMatchObject({ atLatest: true, hasOlder: true })
  })

  it("after a restart, opens with no gap", async () => {
    const host = await open()
    await host.stop()
    post(host, 130)
    await host.start()
    host.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
    await host.until(() => shown(host).length > 0, "rows")
    expect(gaps(shown(host))).toEqual([])
    await host.synced()
    expect(gaps(shown(host))).toEqual([])
    await toTheEnd(host)
    expect(shown(host).at(-1)).toBe(190)
  })

  it("deleting the last message leaves no hole: the next one counts as read once seen", async () => {
    const host = await open()
    host.model.deleteMessages(CHAT, [60n])
    await host.synced()
    host.model.postMessage({ chatId: CHAT, fromId: 2n, text: "next" })
    await host.synced()
    expect(shown(host).slice(-2)).toEqual([59, 61])
    expect(coverage(host)).toHaveLength(1)
    expect(host.ui.window(2)).toMatchObject({ atLatest: true, hasNewer: false, certifiedThrough: "61" })
  })
})
