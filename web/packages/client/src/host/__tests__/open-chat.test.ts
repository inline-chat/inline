import { Method, RpcError_Code } from "@inline-chat/protocol/core"
import { rowKey, type ChatRow, type MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId, type MessageID } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/**
 * A chat opened on screen, against the real host: one the device does not
 * have (a reply thread, a link), and one the account cannot reach, whether
 * from the start or since it opened.
 */

const plan = makeChatId(10)
const side = makeChatId(11)

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

/** A message from long ago: sync has nothing to say about it. */
const said = (mh: ModelHost, chat: bigint, id: bigint, text: string) => {
  mh.model.importMessage({ id, chatId: chat, fromId: 2n, text, date: 1n, reactions: [] })
  mh.model.setBucketHead(`chat:${chat}`, 60, 1)
}

/**
 * The device has `plan`. `side` answers its first message: a reply thread from
 * long ago, which neither the account's chat list nor sync mentions.
 */
const boot = async (options: { empty?: boolean } = {}) => {
  const mh = new ModelHost({ host: { sessionCatalog: true } })
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Plan", participants: [2n] })
  said(mh, 10n, 1n, "start")
  if (options.empty) {
    for (let id = 2n; id <= 200n; id += 1n) said(mh, 10n, id, `later ${id}`)
    mh.model.setReadMaxId(10n, 200n)
  } else {
    await mh.seedDisk()
  }
  mh.model.addChat({ id: 11n, title: "Side", participants: [2n], parent: { chatId: 10n, messageId: 1n } })
  said(mh, 11n, 1n, "aside")
  await mh.start()
  return mh
}

/** What the chat pane subscribes to. */
const open = (mh: ModelHost, chat: typeof plan) => {
  mh.ui.subscribeTo(2, { kind: "chat", chatId: chat })
  mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: chat, anchor: "latest" })
}

const title = (mh: ModelHost, chat: typeof plan) => (mh.ui.state.rows.get(rowKey("chat", chat)) as ChatRow | undefined)?.title
const texts = (mh: ModelHost) => (mh.ui.rows(3) as MessageRow[]).map((row) => row.text)
const asked = (mh: ModelHost, method: Method) => mh.model.rpcLog.filter((entry) => entry.method === method).length

describe("a chat the device does not have", () => {
  it("is read from the server when it opens, without waiting for its messages", async () => {
    const mh = await boot()
    expect(asked(mh, Method.GET_CHATS)).toBe(1)
    mh.fail = (input) => (input.oneofKind === "getChatHistory" ? RpcError_Code.INTERNAL_ERROR : undefined)
    open(mh, side)
    await mh.until(() => title(mh, side) === "Side", "title")
  })

  it("is read once, with its messages", async () => {
    const mh = await boot()
    open(mh, side)
    await mh.until(() => texts(mh).length === 1, "messages")
    await mh.until(() => title(mh, side) === "Side", "title")
    await mh.synced()
    expect(mh.ui.window(3)).toMatchObject({ loading: "none" })
    expect(mh.ui.window(3)?.noAccess).toBeUndefined()
    expect(asked(mh, Method.GET_CHAT)).toBe(1)
  })

  it("brings the message a reply thread answers", async () => {
    const mh = await boot({ empty: true })
    // A new device: of the chat it hangs off, only the last messages are here.
    open(mh, side)
    await mh.until(() => title(mh, side) === "Side", "title")
    expect((mh.ui.state.rows.get(rowKey("message", "10:1")) as MessageRow | undefined)?.text).toBe("start")
    await mh.synced()
    expect(asked(mh, Method.GET_MESSAGES)).toBe(0)
  })

  it("is asked for again on the next connection when the server could not answer", async () => {
    const mh = await boot()
    let broken = true
    mh.fail = (input) => (broken && input.oneofKind === "getChat" ? RpcError_Code.INTERNAL_ERROR : undefined)
    open(mh, side)
    await mh.until(() => texts(mh).length === 1, "messages")
    await mh.synced()
    expect(title(mh, side)).toBeUndefined()
    broken = false
    await mh.transport.disconnect()
    await mh.until(() => title(mh, side) === "Side", "title")
  })
})

describe("a message the server's search found", () => {
  const around = (mh: ModelHost, chat: typeof plan, messageId: string) => {
    mh.ui.subscribeTo(2, { kind: "chat", chatId: chat })
    mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: chat, anchor: { around: messageId as MessageID } })
  }

  it("opens in the middle of a reply thread and of a chat, neither of which is on the device", async () => {
    const mh = await boot()
    const other = makeChatId(12)
    mh.model.addChat({ id: 12n, title: "", participants: [2n] })
    for (let id = 2n; id <= 200n; id += 1n) said(mh, 11n, id, `aside ${id}`)
    for (let id = 1n; id <= 200n; id += 1n) said(mh, 12n, id, `elsewhere ${id}`)
    around(mh, side, "40")
    await mh.until(() => texts(mh).includes("aside 40"), "thread")
    await mh.until(() => title(mh, side) === "Side", "title")
    expect(texts(mh)).not.toContain("aside 200")
    around(mh, other, "30")
    await mh.until(() => texts(mh).includes("elsewhere 30"), "chat")
    expect(texts(mh)).not.toContain("elsewhere 200")
    expect(mh.ui.window(3)?.noAccess).toBeUndefined()
  })
})

describe("a chat the account lost and has back", () => {
  it("comes back with its pins, which sync does not bring", async () => {
    const mh = await boot()
    const recent = makeChatId(12)
    mh.model.addChat({ id: 12n, title: "Recent", participants: [2n] })
    mh.model.postMessage({ chatId: 12n, fromId: 2n, text: "pinned" })
    mh.model.chats.get(12n)!.pins = [1n]
    await mh.synced()
    const pins = () => (mh.ui.state.rows.get(rowKey("chat", recent)) as ChatRow | undefined)?.pinnedMessageIds
    open(mh, recent)
    await mh.until(() => pins()?.length === 1, "pinned")
    mh.model.removeSelf(12n)
    await mh.until(() => title(mh, recent) === undefined, "taken away")
    mh.model.addSelf(12n)
    await mh.until(() => texts(mh).length === 1 && pins()?.length === 1, "back with its pin")
  })
})

describe("one message, for a reply being written to it", () => {
  const wanted = (mh: ModelHost) => mh.ui.rows(9) as MessageRow[]

  it("comes with its sender from far above the messages on screen, then from the device", async () => {
    const mh = await boot({ empty: true })
    open(mh, plan)
    await mh.until(() => mh.ui.window(3)?.loading === "none" && texts(mh).includes("later 200"), "opened")
    expect(texts(mh)).not.toContain("start")
    mh.ui.subscribeTo(9, { kind: "message", chatId: plan, messageId: "1" as MessageID })
    await mh.until(() => wanted(mh).length === 1, "found")
    expect(wanted(mh)[0]?.text).toBe("start")
    expect(mh.ui.state.rows.get(rowKey("user", wanted(mh)[0]!.fromId))).toMatchObject({ firstName: "Ada" })
    const before = asked(mh, Method.GET_MESSAGES)
    mh.ui.post({ kind: "unsubscribe", sub: 9 })
    mh.ui.subscribeTo(9, { kind: "message", chatId: plan, messageId: "1" as MessageID })
    await mh.until(() => wanted(mh).length === 1, "found again")
    expect(asked(mh, Method.GET_MESSAGES)).toBe(before)
  })

  it("is not asked for again and again when it is gone", async () => {
    const mh = await boot()
    open(mh, plan)
    mh.ui.subscribeTo(9, { kind: "message", chatId: plan, messageId: "999" as MessageID })
    await mh.synced()
    await mh.until(() => asked(mh, Method.GET_MESSAGES) > 0, "asked")
    const before = asked(mh, Method.GET_MESSAGES)
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "news" })
    await mh.until(() => texts(mh).includes("news"), "news")
    expect(wanted(mh)).toEqual([])
    expect(asked(mh, Method.GET_MESSAGES)).toBe(before)
  })
})

describe("a chat the account cannot reach", () => {
  it("says so, also while it is asked for again, and shows once the account may see it", async () => {
    const mh = await boot()
    mh.model.removeSelf(11n)
    open(mh, side)
    await mh.until(() => mh.ui.window(3)?.noAccess === true, "refused")
    await mh.synced()
    const before = asked(mh, Method.GET_CHAT_HISTORY)

    const seen: (true | undefined)[] = []
    const stop = mh.ui.observe(() => seen.push(mh.ui.window(3)?.noAccess))
    mh.ui.post({ kind: "ensure", sub: 3, range: "latest" })
    await mh.until(() => asked(mh, Method.GET_CHAT_HISTORY) > before && mh.ui.window(3)?.loading === "none", "asked again")
    stop()
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((noAccess) => noAccess === true)).toBe(true)

    // Added back, and the news of it is lost: Check Again finds it all the same.
    mh.endpoint.interceptor = (frame) => (frame.kind === "push" || frame.kind === "hint" ? "drop" : "deliver")
    mh.model.addSelf(11n)
    mh.ui.post({ kind: "ensure", sub: 3, range: "latest" })
    await mh.until(() => title(mh, side) === "Side" && texts(mh).length === 1, "shown")
    expect(mh.ui.window(3)?.noAccess).toBeUndefined()
  })

  it("says so when it is taken away while it shows, without asking, and comes back by itself", async () => {
    const mh = await boot()
    open(mh, plan)
    await mh.until(() => texts(mh).length === 1, "shown")
    await mh.synced()
    const before = asked(mh, Method.GET_CHAT_HISTORY) + asked(mh, Method.GET_CHAT)
    mh.model.removeSelf(10n)
    await mh.until(() => mh.ui.window(3)?.noAccess === true, "taken away")
    await mh.synced()
    expect(texts(mh)).toEqual([])
    expect(asked(mh, Method.GET_CHAT_HISTORY) + asked(mh, Method.GET_CHAT)).toBe(before)

    mh.model.addSelf(10n)
    await mh.until(() => texts(mh).length === 1 && title(mh, plan) === "Plan", "back")
    expect(mh.ui.window(3)?.noAccess).toBeUndefined()
  })

  it("stays quiet about a chat that is on the device, whatever a page was answered", async () => {
    const mh = await boot()
    mh.fail = (input) => (input.oneofKind === "getChatHistory" ? RpcError_Code.PEER_ID_INVALID : undefined)
    open(mh, plan)
    await mh.until(() => texts(mh).length === 1, "stored rows")
    await mh.synced()
    expect(mh.ui.window(3)?.noAccess).toBeUndefined()
  })
})
