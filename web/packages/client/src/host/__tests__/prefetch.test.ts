import { GetChatHistoryMode, RpcError_Code, type RpcCall } from "@inline-chat/protocol/core"
import type { MessageRow } from "@inline/core-protocol"
import { chatId as makeChatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { encodeChat, encodeDialog, encodeMessage, encodeUser } from "../../testing/server-model"
import { PREFETCH_CHATS } from "../prefetch"
import { ModelHost } from "./model-host"

/**
 * The first load of the chat catalog on an empty device (`CoreResource.firstLoad`)
 * and the histories read before anyone opens them.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

type HistoryInput = Extract<RpcCall["input"], { oneofKind: "getChatHistory" }>["getChatHistory"]

/** `count` chats of 30 messages each, and a server that answers the catalog. */
const create = (count: number) => {
  const mh = new ModelHost({ host: { sessionCatalog: true, pageSize: 20 } })
  running.push(mh)
  const { model } = mh
  model.addUser(2n, "Ada")
  for (let index = 1; index <= count; index += 1) {
    const id = BigInt(index * 10)
    model.addChat({ id, title: `Chat ${index}`, participants: [2n] })
    for (let n = 1; n <= 30; n += 1) model.postMessage({ chatId: id, fromId: 2n, text: `m${n}` })
    model.setReadMaxId(id, 30n)
  }
  const history: HistoryInput[] = []
  const catalog = { refuse: false, asked: 0 }
  mh.respond = (_method, input) => {
    if (input.oneofKind === "getChatHistory") history.push(input.getChatHistory)
    if (input.oneofKind === "getMe") return { result: { oneofKind: "getMe", getMe: { user: encodeUser(model.users.get(model.selfUserId)!) } } }
    if (input.oneofKind !== "getChats") return undefined
    catalog.asked += 1
    if (catalog.refuse) return { error: { code: RpcError_Code.INTERNAL_ERROR, message: "refused" } }
    const chats = [...model.chats.values()]
    return {
      result: {
        oneofKind: "getChats",
        getChats: {
          chats: chats.map(encodeChat),
          dialogs: chats.map((chat) => encodeDialog(chat, model.dialogs.get(chat.id)!, model.unreadCount(chat.id))),
          users: [...model.users.values()].map(encodeUser),
          messages: chats.map((chat) => encodeMessage([...chat.messages.values()].at(-1)!, model.selfUserId)),
          spaces: [],
        },
      } as never,
    }
  }
  return { mh, history, catalog }
}

const chatsAsked = (history: readonly HistoryInput[]) =>
  history.map(({ peerId }) => (peerId?.type.oneofKind === "chat" ? Number(peerId.type.chat.chatId) : undefined))

describe("first load", () => {
  it("is loading on an empty device until the chats arrive, and absent on a device that has some", async () => {
    const { mh } = create(2)
    await mh.start()
    await mh.until(() => mh.ui.core(1)?.firstLoad === undefined, "loaded")
    await mh.stop()
    await mh.start()
    expect(mh.ui.core(1)?.firstLoad).toBeUndefined()
  })

  it("says the chats could not be loaded after the server kept refusing, and loads them when asked again", async () => {
    const { mh, catalog } = create(2)
    catalog.refuse = true
    // Not "connected" while it goes on: catching up asks for the same list.
    await mh.start({ online: false })
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    expect(mh.ui.core(1)?.firstLoad).toBe("loading")
    await mh.until(() => mh.ui.core(1)?.firstLoad === "failed", "failed", 120_000)
    expect(catalog.asked).toBeGreaterThanOrEqual(4)
    mh.ui.subscribeTo(2, { kind: "sidebar", mode: "all" })
    expect(mh.ui.list(2) ?? []).toEqual([])

    catalog.refuse = false
    mh.intent("retry", { kind: "retrySync" })
    await mh.until(() => mh.ui.core(1)?.firstLoad === undefined, "loaded")
    await mh.until(() => mh.ui.list(2).length === 2, "chats")
  })
})

describe("history prefetch", () => {
  it("reads the newest page of the first chats, one at a time and once; one then opens with its messages", async () => {
    const { mh, history } = create(PREFETCH_CHATS + 3)
    await mh.start()
    await mh.until(() => history.length >= PREFETCH_CHATS, "prefetched")
    await mh.synced()
    expect(history).toHaveLength(PREFETCH_CHATS)
    expect(history.every(({ mode }) => mode === GetChatHistoryMode.HISTORY_MODE_LATEST)).toBe(true)
    expect(new Set(chatsAsked(history)).size).toBe(PREFETCH_CHATS)

    const first = chatsAsked(history)[0]
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: makeChatId(first!), anchor: "latest" })
    // The window's first state already has the page: nothing to wait for.
    await mh.until(() => mh.ui.window(2) !== undefined, "window")
    expect((mh.ui.rows(2) as MessageRow[]).filter((row) => row.kind === "message").length).toBe(20)

    // Another start has them on the device and asks for none of these.
    await mh.synced()
    await mh.stop()
    history.length = 0
    await mh.start()
    await mh.synced()
    expect(history).toEqual([])
  })

  it("reads around the read marker when the unread messages start above the newest page", async () => {
    const { mh, history } = create(1)
    mh.model.setReadMaxId(10n, 5n)
    await mh.start()
    await mh.until(() => history.length === 1, "prefetched")
    expect(history[0]).toMatchObject({ mode: GetChatHistoryMode.HISTORY_MODE_AROUND, anchorId: 5n })
  })

  it("leaves a refused chat for the next connection and goes on with the others", async () => {
    const { mh, history } = create(3)
    mh.fail = (input) => {
      if (input.oneofKind !== "getChatHistory") return undefined
      history.push(input.getChatHistory)
      return RpcError_Code.INTERNAL_ERROR
    }
    await mh.start()
    await mh.until(() => history.length === 3, "asked")
    await mh.synced()
    expect(history).toHaveLength(3)
    mh.fail = undefined
    await mh.settleUntil(mh.transport.disconnect("blip"))
    await mh.until(() => history.length === 6, "asked again")
  })

})
