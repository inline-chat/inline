import { Method, RpcError_Code } from "@inline-chat/protocol/core"
import type { ChatRow, MessageRow, TxId } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { MediaModelHost } from "./media-host"
import { ModelHost } from "./model-host"

/**
 * A thread made here has its ID before the server has made it (reserved
 * ahead), and is in the sidebar at once. Until the server has it, nothing
 * about it may be asked or sent: calls are worked on side by side.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

/** The server needs half a second to make a thread; everything else is answered meanwhile. */
const WORK = 500

const boot = async <Host extends ModelHost = ModelHost>(mh = new ModelHost({ host: { sessionCatalog: true } }) as Host) => {
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "Look at this" })
  await mh.seedDisk()
  await mh.start()
  // The first thread of a new device asks for reserved IDs; they are there for the ones after it.
  mh.intent(tx("first"), { kind: "createThread", title: "First" })
  await mh.final(tx("first"))
  await mh.synced()
  mh.endpoint.takes = ({ oneofKind }) => (oneofKind === "createChat" ? WORK : 0)
  mh.model.rpcLog.length = 0
  return mh
}

const tx = (name: string) => name as TxId
const refused = (mh: ModelHost) => mh.model.rpcLog.filter((entry) => !entry.ok).map((entry) => Method[entry.method])
const onServer = (mh: ModelHost, chatId: ChatID) => mh.model.chatState(BigInt(chatId)).messages.map((message) => message.text)
const shown = (mh: ModelHost) => (mh.ui.rows(6) as MessageRow[]).map((row) => [row.text, row.state])
const listed = (mh: ModelHost) => [...mh.ui.state.rows.values()].find((row): row is ChatRow => row.kind === "chat" && row.title === "Launch")

/** Press Create: the thread is in the sidebar, and opened from there. */
const make = async (mh: ModelHost) => {
  mh.ui.subscribeTo(4, { kind: "sidebar", mode: "inbox" })
  mh.intent(tx("new"), { kind: "createThread", title: "Launch", participantIds: ["2" as never] })
  await mh.until(() => listed(mh) !== undefined, "the thread in the sidebar")
  open(mh, listed(mh)!.id)
  return listed(mh)!.id
}
const open = (mh: ModelHost, chatId: ChatID) => {
  mh.ui.subscribeTo(5, { kind: "chat", chatId })
  mh.ui.subscribeTo(6, { kind: "chatWindow", chatId, anchor: "latest" })
}
const write = (mh: ModelHost, chatId: ChatID, clientKey: string, text: string) => mh.intent(tx(clientKey), { kind: "sendText", chatId, clientKey, text })

describe("a thread the server is still making", () => {
  it("is empty without being asked for, and takes messages that go out when it is there", async () => {
    const mh = await boot()
    const chatId = await make(mh)
    await mh.until(() => mh.ui.window(6)?.loading === "none", "a window with nothing to load")
    expect(mh.ui.window(6)).toMatchObject({ hasOlder: false, hasNewer: false, atLatest: true })
    write(mh, chatId, "101", "Hello")
    write(mh, chatId, "102", "Second")
    await mh.until(() => mh.ui.list(6).length === 2, "both messages in the window")
    expect(shown(mh)).toEqual([["Hello", "sending"], ["Second", "sending"]])
    expect(mh.model.chats.has(BigInt(chatId))).toBe(false)
    expect(mh.results(tx("new"))).toEqual(["accepted"])

    expect(await mh.final(tx("new"))).toMatchObject({ status: "confirmed", created: { chatId } })
    expect(mh.model.chats.has(BigInt(chatId))).toBe(true)
    await mh.final(tx("102"))
    await mh.synced()
    expect(refused(mh)).toEqual([])
    expect(onServer(mh, chatId)).toEqual(["Hello", "Second"])
    expect(shown(mh)).toEqual([["Hello", "sent"], ["Second", "sent"]])
    expect(mh.model.rpcLog.map((entry) => entry.method)).not.toContain(Method.GET_CHAT_HISTORY)
  })

  it("comes before everything else about it: a photo, another name, what is forwarded to it, its bot commands", async () => {
    const mh = await boot(new MediaModelHost({ host: { sessionCatalog: true } }))
    const early: string[] = []
    let chatId!: ChatID
    mh.respond = (method, input) => {
      const names = JSON.stringify(input, (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value)).includes(chatId)
      if (names && !mh.model.chats.has(BigInt(chatId))) early.push(Method[method])
      if (method === Method.UPDATE_CHAT_INFO) return { result: { oneofKind: "updateChatInfo", updateChatInfo: {} } }
      if (method === Method.FORWARD_MESSAGES) return { result: { oneofKind: "forwardMessages", forwardMessages: { updates: [] } } }
      if (method === Method.GET_PEER_BOT_COMMANDS) return { result: { oneofKind: "getPeerBotCommands", getPeerBotCommands: { bots: [] } } }
      return undefined
    }
    chatId = await make(mh)
    const attachmentId = "a".repeat(24)
    mh.intent(tx("file"), { kind: "attachFile", attachmentId, file: new Blob(["photo"], { type: "image/jpeg" }), fileName: "photo.jpg", mimeType: "image/jpeg", width: 8, height: 6 })
    await mh.final(tx("file"))
    mh.intent(tx("101"), { kind: "sendMedia", chatId, clientKey: "101", attachmentId })
    mh.intent(tx("name"), { kind: "updateChatInfo", chatId, title: "Launch day" })
    mh.intent(tx("forward"), { kind: "forwardMessages", chatId: "10" as ChatID, messageIds: ["1" as never], toChatId: chatId })
    mh.intent(tx("commands"), { kind: "botCommands", chatId })
    for (const name of ["new", "101", "name", "forward", "commands"]) expect(await mh.final(tx(name))).toMatchObject({ status: "confirmed" })
    expect(early).toEqual(["CREATE_CHAT"])
    expect(shown(mh)).toEqual([["", "sent"]])
  })

  it("is gone when the server will not make it, and the reason is told", async () => {
    const mh = await boot()
    mh.respond = (method) =>
      method === Method.CREATE_CHAT ? { error: { code: RpcError_Code.BAD_REQUEST, message: "A thread with that name already exists" } } : undefined
    await make(mh)
    expect(await mh.final(tx("new"))).toMatchObject({ status: "rejected", reason: "server", message: "A thread with that name already exists." })
    await mh.synced()
    expect(listed(mh)).toBeUndefined()
    expect(mh.ui.window(6)).toMatchObject({ loading: "none", noAccess: true })
  })

  it("keeps what was written in it when the server will not make it", async () => {
    const mh = await boot()
    mh.fail = ({ oneofKind }) => (oneofKind === "createChat" ? RpcError_Code.SPACE_ADMIN_REQUIRED : undefined)
    const chatId = await make(mh)
    write(mh, chatId, "101", "Hello")
    expect(await mh.final(tx("new"))).toMatchObject({ status: "rejected", message: "Only space admins can do that." })
    await mh.synced()
    expect(shown(mh)).toEqual([["Hello", "failed"]])
    expect(mh.results(tx("101")).at(-1)).toBe("rejected")
    // The question whether it has the thread after all, and nothing else about it.
    expect(refused(mh)).toEqual(["CREATE_CHAT", "GET_CHAT"])

    // There is no chat to go back to: it stays without it too, until it is closed or deleted.
    mh.intent(tx("empty"), { kind: "deleteMessages", chatId, messageIds: [], clientKeys: ["101"] })
    await mh.final(tx("empty"))
    write(mh, chatId, "102", "Second")
    await mh.final(tx("102"))
    await mh.synced()
    expect(listed(mh)).toBeDefined()
    expect(shown(mh)).toEqual([["Second", "failed"]])
    expect(refused(mh)).toEqual(["CREATE_CHAT", "GET_CHAT"])
  })

  it("is there when only the answer was lost, with what somebody wrote in it meanwhile", async () => {
    const mh = await boot()
    const chatId = await make(mh)
    write(mh, chatId, "101", "Hello")
    // The connection ends before the server can say that it made it. Nobody waits for that: it goes on by itself.
    await mh.time.advance(WORK / 2)
    await mh.transport.disconnect("away")
    expect(await mh.final(tx("new"))).toMatchObject({ status: "confirmed", created: { chatId } })
    await mh.until(() => mh.model.chats.has(BigInt(chatId)), "the server has it")
    mh.model.postMessage({ chatId: BigInt(chatId), fromId: 2n, text: "Nice!" })
    await mh.final(tx("101"))
    // It is made once: asked for it again, the server refuses. It has it, though.
    await mh.until(() => refused(mh).length > 0, "asked for it again")
    await mh.synced()
    expect(refused(mh)).toEqual(["CREATE_CHAT"])
    expect(onServer(mh, chatId)).toEqual(["Nice!", "Hello"])
    expect(shown(mh)).toEqual([["Nice!", "sent"], ["Hello", "sent"]])
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("goes on after a restart: the thread first, then its messages", async () => {
    const mh = await boot()
    // The tab is closed before the server gets to it.
    mh.endpoint.takes = () => 60_000
    const chatId = await make(mh)
    write(mh, chatId, "101", "Hello")
    write(mh, chatId, "102", "Second")
    await mh.until(() => mh.ui.list(6).length === 2, "both messages in the window")
    await mh.stop()
    expect(mh.model.chats.has(BigInt(chatId))).toBe(false)

    await mh.start({ sideBySide: true })
    open(mh, chatId)
    await mh.until(() => shown(mh).length === 2 && shown(mh).every(([, state]) => state === "sent"), "both sent")
    await mh.synced()
    expect(refused(mh)).toEqual([])
    expect(onServer(mh, chatId)).toEqual(["Hello", "Second"])
  })
})

describe("a thread without a title", () => {
  it("opens at once, takes its first message, and sends that once when it is there", async () => {
    const mh = await boot()
    mh.intent(tx("new"), { kind: "createThread", placeholderTitle: "Hello" })
    await mh.until(() => mh.ui.result(tx("new")) !== undefined, "an answer")
    const answer = mh.ui.result(tx("new"))!
    expect(answer).toMatchObject({ status: "accepted", created: { chatId: expect.any(String) } })
    const { chatId } = answer.created!
    open(mh, chatId!)
    write(mh, chatId!, "101", "Hello")
    await mh.until(() => shown(mh).length === 1, "the message in the window")
    expect(mh.model.chats.has(BigInt(chatId!))).toBe(false)
    expect(await mh.final(tx("new"))).toMatchObject({ status: "confirmed", created: { chatId } })
    expect(await mh.final(tx("101"))).toMatchObject({ status: "confirmed" })
    await mh.synced()
    expect(refused(mh)).toEqual([])
    expect(onServer(mh, chatId!)).toEqual(["Hello"])
    expect(mh.model.rpcLog.filter(({ method }) => method === Method.SEND_MESSAGE)).toHaveLength(1)
  })

  it("opens offline too, and is made and written in when the connection is back", async () => {
    const mh = await boot()
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
    await mh.until(() => mh.ui.core(1)?.connection === "waitingForNetwork", "offline")
    mh.intent(tx("new"), { kind: "createThread", placeholderTitle: "Hello" })
    const chatId = (await mh.final(tx("new"))).created!.chatId!
    open(mh, chatId)
    write(mh, chatId, "101", "Hello")
    await mh.until(() => shown(mh).length === 1, "the message in the window")
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    expect(await mh.final(tx("101"))).toMatchObject({ status: "confirmed" })
    await mh.synced()
    expect(onServer(mh, chatId)).toEqual(["Hello"])
  })

  it("is untitled for the server, and called what the page says until it has a name", async () => {
    const mh = await boot()
    const asked: unknown[] = []
    const { respond } = mh
    mh.respond = (method, input) => {
      if (input.oneofKind === "createChat") asked.push([input.createChat.title, input.createChat.placeholderTitle])
      return respond?.(method, input)
    }
    mh.ui.subscribeTo(4, { kind: "sidebar", mode: "inbox" })
    mh.intent(tx("named"), { kind: "createThread", placeholderTitle: "Look at this" })
    const chats = () => [...mh.ui.state.rows.values()].filter((row): row is ChatRow => row.kind === "chat").map((row) => row.title)
    await mh.until(() => chats().includes("Look at this"), "the thread in the sidebar")
    expect((await mh.final(tx("named"))).status).toBe("confirmed")
    mh.intent(tx("bare"), { kind: "createThread" })
    expect((await mh.final(tx("bare"))).status).toBe("confirmed")
    mh.intent(tx("titled"), { kind: "createThread", title: "Launch", placeholderTitle: "Look at this" })
    expect((await mh.final(tx("titled"))).status).toBe("confirmed")
    expect(asked).toEqual([[undefined, "Look at this"], [undefined, undefined], ["Launch", undefined]])
  })
})
