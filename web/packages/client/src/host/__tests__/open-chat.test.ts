import { Method, RpcError_Code } from "@inline-chat/protocol/core"
import { rowKey, type ChatRow, type MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

/** A chat opened on screen, against the real host: one the device does not have (a reply thread, a link). */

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
