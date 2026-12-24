import { Method, Update, type Message, type Peer } from "@inline-chat/protocol/core"
import type { ChatRow, DialogRow } from "@inline/core-protocol"
import { afterEach, describe, expect, it } from "vitest"
import type { RpcOutcome } from "../../testing/server-model"
import { ModelHost } from "./model-host"

/**
 * Chats that come into being while the app is open: made by somebody else, or
 * on another device of the account. The server makes a dialog's row only when
 * it is asked for the chat or the list, so what it sends has none.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const boot = async (options: { online?: boolean } = {}) => {
  const mh = new ModelHost({ host: { sessionCatalog: true } })
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Plan", participants: [2n] })
  await mh.seedDisk()
  await mh.start(options)
  mh.ui.subscribeTo(2, { kind: "sidebar", mode: "all" })
  mh.ui.subscribeTo(3, { kind: "sidebar", mode: "inbox" })
  await mh.until(() => mh.ui.list(2).length === 1, "the list")
  return mh
}

const row = (mh: ModelHost, chatId: string) => mh.ui.rows(2).find((candidate) => (candidate as DialogRow).chatId === chatId) as DialogRow | undefined
const asked = (mh: ModelHost, method: Method) => mh.model.rpcLog.filter((entry) => entry.method === method).length

describe("a new thread", () => {
  it("is on the list as soon as it is made, closed, and counts its messages", async () => {
    const mh = await boot()
    const before = asked(mh, Method.GET_CHAT)
    mh.model.startChat({ id: 11n, title: "Launch", participants: [2n], messagesOpen: false })
    await mh.synced()
    expect(row(mh, "11")).toMatchObject({ chatId: "11", unreadCount: 0 })
    expect(mh.ui.list(3)).toHaveLength(0)

    mh.model.postMessage({ chatId: 11n, fromId: 2n, text: "one" })
    mh.model.postMessage({ chatId: 11n, fromId: 1n, text: "mine, from my phone" })
    mh.model.postMessage({ chatId: 11n, fromId: 2n, text: "two" })
    await mh.synced()
    expect(row(mh, "11")?.unreadCount).toBe(2)
    expect(asked(mh, Method.GET_CHAT)).toBe(before)
  })

  it("is on it with what it missed when it was made while the device was away", async () => {
    const mh = await boot()
    await mh.transport.disconnect("away")
    mh.model.startChat({ id: 11n, title: "Launch", participants: [2n], messagesOpen: false })
    for (const text of ["one", "two", "three"]) mh.model.postMessage({ chatId: 11n, fromId: 2n, text })
    await mh.until(() => mh.ui.core(1)?.connection === "connected", "connected")
    await mh.synced()
    expect(row(mh, "11")?.unreadCount).toBe(3)
  })

  it("is not listed when it is a reply thread", async () => {
    const mh = await boot()
    const parent = mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "thoughts?" })
    const thread = mh.model.addChat({ id: 11n, title: "Re: thoughts?", participants: [2n], parent: { chatId: 10n, messageId: parent.id } })
    await mh.transport.pushUpdates([Update.create({ seq: 1, date: 1n, update: { oneofKind: "newChat", newChat: { chat: { ...mh.model.encodeChat(thread), seq: 1 } } } })])
    await mh.synced()
    expect(mh.ui.rows(2).map((candidate) => (candidate as DialogRow).chatId)).toEqual(["10"])
  })
})

/** The account's chat with Bea, which the test's server knows and the device does not. */
const direct = (mh: ModelHost, { fromId }: { fromId: bigint }) => {
  mh.model.addUser(3n, "Bea")
  const peer: Peer = { type: { oneofKind: "user", user: { userId: 3n } } }
  const message: Message = { id: 1n, fromId, peerId: peer, chatId: 20n, message: "hi", out: fromId === 1n, date: BigInt(mh.time.nowSeconds()) }
  mh.respond = (method): RpcOutcome | undefined =>
    method === Method.GET_CHAT
      ? {
          result: {
            oneofKind: "getChat",
            getChat: {
              chat: { id: 20n, title: "Bea", peerId: peer, date: 1n, lastMsgId: 1n, seq: 1 },
              dialog: { peer, chatId: 20n, open: true, order: "U", unreadCount: fromId === 1n ? 0 : 1 },
              user: { id: 3n, firstName: "Bea" },
              pinnedMessageIds: [],
              messages: [],
            },
          },
        }
      : undefined
  return Update.create({ seq: 1, date: message.date, update: { oneofKind: "newMessage", newMessage: { message } } })
}

describe("a new direct chat", () => {
  for (const [who, fromId] of [["the account's other device", 1n], ["the other person", 3n]] as const) {
    it(`is in the sidebar once ${who} wrote its first message`, async () => {
      const mh = await boot()
      const before = asked(mh, Method.GET_CHAT)
      await mh.transport.pushUpdates([direct(mh, { fromId })])
      await mh.until(() => mh.ui.list(3).length === 1, "in the sidebar")
      expect(row(mh, "20")).toMatchObject({ open: true, unreadCount: fromId === 1n ? 0 : 1 })
      expect(mh.ui.state.rows.get("chat:20" as never) as ChatRow | undefined).toMatchObject({ title: "Bea" })
      expect(asked(mh, Method.GET_CHAT)).toBe(before + 1)
    })
  }
})
