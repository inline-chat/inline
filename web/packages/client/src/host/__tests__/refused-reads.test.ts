import type { DialogRow, Intent, TxId } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { RpcError_Code } from "@inline-chat/protocol/core"
import { afterEach, describe, expect, it } from "vitest"
import { ModelHost } from "./model-host"

const CHAT = "10" as ChatID
const running: ModelHost[] = []
afterEach(async () => {
  for (const mh of running.splice(0)) await mh.dispose()
})

const boot = async () => {
  const mh = new ModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  for (let i = 1; i <= 5; i++) post(mh, i)
  await mh.seedDisk()
  await start(mh)
  return mh
}
const post = (mh: ModelHost, i: number) => mh.model.postMessage({ chatId: 10n, fromId: 2n, text: `Message ${i}` })
const start = async (mh: ModelHost) => {
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: CHAT, anchor: "latest" })
  mh.ui.subscribeTo(3, { kind: "chat", chatId: CHAT })
  await mh.synced()
}
/** After half a second. */
const refuse = (mh: ModelHost) => {
  mh.endpoint.takes = ({ oneofKind }) => (oneofKind === "readMessages" ? 500 : 0)
  mh.fail = ({ oneofKind }) => (oneofKind === "readMessages" ? RpcError_Code.INTERNAL_ERROR : undefined)
}
const read = (mh: ModelHost, name: string, to: number) => mh.intent(name as TxId, { kind: "markRead", chatId: CHAT, maxId: `${to}` as MessageID })
const unread = (mh: ModelHost) => [...mh.ui.state.rows.values()].find((row): row is DialogRow => row.kind === "dialog" && row.chatId === CHAT)?.unreadCount

describe("a read the server refuses", () => {
  it.each<[string, Intent]>([
    ["a chat that was read", { kind: "markRead", chatId: CHAT, maxId: "5" as MessageID }],
    ["one marked as read", { kind: "readAll", chatId: CHAT }],
  ])("is taken back: %s", async (_what, intent) => {
    const mh = await boot()
    expect(unread(mh)).toBe(5)
    refuse(mh)
    mh.intent("read" as TxId, intent)
    await mh.until(() => unread(mh) === 0, "read at once")
    await mh.until(() => unread(mh) === 5, "unread again")
    // It can be read after that.
    mh.fail = undefined
    mh.intent("again" as TxId, intent)
    await mh.final("again" as TxId)
    expect(unread(mh)).toBe(0)
    expect(mh.model.unreadCount(10n)).toBe(0)
  })

  it("leaves what came meanwhile in the count, and how far another device read", async () => {
    const mh = await boot()
    refuse(mh)
    read(mh, "read", 5)
    await mh.until(() => unread(mh) === 0, "read at once")
    mh.model.readOnOtherDevice(10n, 2n)
    post(mh, 6)
    await mh.until(() => unread(mh) === 1, "the new one")
    await mh.until(() => unread(mh) !== 1, "refused")
    expect(unread(mh)).toBe(4)
    await mh.synced()
    expect(unread(mh)).toBe(mh.model.unreadCount(10n))
  })

  it.each<[string, Intent]>([
    ["a chat that was read", { kind: "markRead", chatId: CHAT, maxId: "5" as MessageID }],
    ["one marked as read", { kind: "readAll", chatId: CHAT }],
  ])("is taken back also after a restart: %s", async (_what, intent) => {
    const mh = await boot()
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
    mh.intent("read" as TxId, intent)
    await mh.until(() => unread(mh) === 0, "read at once")
    refuse(mh)
    await mh.stop()
    await start(mh)
    refuse(mh)
    await mh.until(() => unread(mh) === 5, "unread again")
  })
})
