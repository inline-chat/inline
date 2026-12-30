import { Method, RpcError_Code } from "@inline-chat/protocol/core"
import { sentMessageRowId, type ChatRow, type DialogRow, type DraftRow, type MessageRow, type TxId, type WaitingFilesResource } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { MediaModelHost } from "./media-host"
import { ModelHost } from "./model-host"

/**
 * Reply in Thread opens the thread under an ID reserved ahead, before the
 * server has made it, connected or not. The server keeps one thread per
 * message: when somebody else was first it answers with theirs, and what was
 * written here goes there.
 */

const running: ModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

/** The server needs half a second to make a thread; everything else is answered meanwhile. */
const WORK = 500
const PARENT = "10" as ChatID
/** Ada's message, which gets the thread. */
const ANCHOR = "1" as MessageID

const boot = async <Host extends ModelHost = ModelHost>(mh = new ModelHost({ host: { sessionCatalog: true } }) as Host) => {
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "Look  at\nthis" })
  await mh.seedDisk()
  await mh.start()
  await mh.synced()
  mh.endpoint.takes = ({ oneofKind }) => (oneofKind === "createSubthread" ? WORK : 0)
  mh.ui.subscribeTo(3, { kind: "chatWindow", chatId: PARENT, anchor: "latest" })
  mh.ui.subscribeTo(4, { kind: "sidebar", mode: "inbox" })
  await mh.until(() => mh.ui.list(3).length === 1, "the message to answer")
  mh.model.rpcLog.length = 0
  return mh
}

const tx = (name: string) => name as TxId
const calls = (mh: ModelHost, method: Method) => mh.model.rpcLog.filter((entry) => entry.method === method).length
const refused = (mh: ModelHost) => mh.model.rpcLog.filter((entry) => !entry.ok).map((entry) => Method[entry.method])
const texts = (mh: ModelHost, chatId: ChatID) => mh.model.chatState(BigInt(chatId)).messages.map((message) => message.text)
const shown = (mh: ModelHost, sub = 6) => (mh.ui.rows(sub) as MessageRow[]).map((row) => [row.text, row.state])
const rows = <Row extends { kind: string }>(mh: ModelHost, kind: Row["kind"]) => [...mh.ui.state.rows.values()].filter((row) => row.kind === kind) as unknown as Row[]
const chat = (mh: ModelHost, id: ChatID) => rows<ChatRow>(mh, "chat").find((row) => row.id === id)
const draft = (mh: ModelHost, id: ChatID) => rows<DraftRow>(mh, "draft").find((row) => row.id === id)?.text
const inSidebar = (mh: ModelHost, id: ChatID) => (mh.ui.rows(4) as unknown as DialogRow[]).some((row) => row.chatId === id)
const anchor = (mh: ModelHost) => (mh.ui.rows(3) as MessageRow[])[0]!

const start = (mh: ModelHost, name = "reply") => mh.intent(tx(name), { kind: "createReplyThread", chatId: PARENT, messageId: ANCHOR })
/** Press Reply in Thread, and open what it gives. */
const reply = async (mh: ModelHost) => {
  start(mh)
  await mh.until(() => mh.ui.result(tx("reply")) !== undefined, "an answer")
  const { status, created } = mh.ui.result(tx("reply"))!
  expect(status).toBe("accepted")
  const chatId = created!.chatId!
  open(mh, chatId)
  return chatId
}
const open = (mh: ModelHost, chatId: ChatID, sub = 5) => {
  mh.ui.subscribeTo(sub, { kind: "chat", chatId })
  mh.ui.subscribeTo(sub + 1, { kind: "chatWindow", chatId, anchor: "latest" })
  mh.ui.subscribeTo(sub + 10, { kind: "draft", chatId })
}
const write = (mh: ModelHost, chatId: ChatID, clientKey: string, text: string) => mh.intent(tx(clientKey), { kind: "sendText", chatId, clientKey, text })
const ids = (mh: ModelHost, sub: number) => (mh.ui.rows(sub) as MessageRow[]).map((row) => row.id)

const withMedia = () => new MediaModelHost({ host: { sessionCatalog: true } })
const PHOTO = "a".repeat(24)
const attachPhoto = async (mh: ModelHost) => {
  const file = new Blob(["photo"], { type: "image/jpeg" })
  mh.intent(tx("file"), { kind: "attachFile", attachmentId: PHOTO, file, fileName: "photo.jpg", mimeType: "image/jpeg", width: 8, height: 6 })
  await mh.final(tx("file"))
}
const wait = async (mh: ModelHost, attachmentId: string, chatId: ChatID, position: number) => {
  const file = new Blob(["photo"], { type: "image/jpeg" })
  mh.intent(tx(attachmentId), { kind: "attachFile", attachmentId, file, fileName: "photo.jpg", mimeType: "image/jpeg", chatId, position })
  expect((await mh.final(tx(attachmentId))).status).toBe("confirmed")
}
const waitsIn = (mh: ModelHost, expected: readonly (readonly [string, ChatID])[]) => {
  mh.ui.subscribeTo(30, { kind: "waitingFiles" })
  return mh.until(() => {
    const resource = mh.ui.state.resources.get(30)
    const files = resource?.kind === "waitingFiles" ? (resource as WaitingFilesResource).files : []
    return JSON.stringify(files.map(({ id, chatId }) => [id, chatId])) === JSON.stringify(expected)
  }, "the waiting files")
}
const sendPhoto = (mh: ModelHost, chatId: ChatID, clientKey: string) =>
  mh.intent(tx(clientKey), { kind: "sendMedia", chatId, clientKey, attachmentId: PHOTO, text: "A photo" })
const goOffline = async (mh: ModelHost) => {
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
  await mh.until(() => mh.ui.core(1)?.connection !== "connected", "offline")
}
const goOnline = (mh: ModelHost) => mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })

describe("a reply thread the server is still making", () => {
  it("opens at once under the message, named after it, and takes messages that go out when it is there", async () => {
    const mh = await boot()
    const chatId = await reply(mh)
    await mh.until(() => mh.ui.window(6)?.loading === "none", "a window with nothing to load")
    expect(chat(mh, chatId)).toMatchObject({ title: "Look at this", parentChatId: PARENT, parentMessageId: ANCHOR })
    expect(anchor(mh).replies).toMatchObject({ chatId, count: 0 })
    expect(inSidebar(mh, chatId)).toBe(false)
    write(mh, chatId, "101", "Hello")
    write(mh, chatId, "102", "Second")
    await mh.until(() => mh.ui.list(6).length === 2, "both messages in the window")
    expect(shown(mh)).toEqual([["Hello", "sending"], ["Second", "sending"]])
    // Nothing is missing around them: a page to load would show as a gap under the message, and as "Jump to latest".
    expect(mh.ui.window(6)).toMatchObject({ hasOlder: false, hasNewer: false, atLatest: true })
    expect(mh.model.chats.has(BigInt(chatId))).toBe(false)

    expect(await mh.final(tx("reply"))).toMatchObject({ status: "confirmed", created: { chatId } })
    await mh.final(tx("102"))
    await mh.synced()
    expect(refused(mh)).toEqual([])
    expect(texts(mh, chatId)).toEqual(["Hello", "Second"])
    expect(shown(mh)).toEqual([["Hello", "sent"], ["Second", "sent"]])
    expect(anchor(mh).replies).toMatchObject({ chatId })
    expect(inSidebar(mh, chatId)).toBe(false)
  })

  it("is one thread however often it is asked for", async () => {
    const mh = await boot()
    start(mh, "one")
    start(mh, "two")
    const [one, two] = [await mh.final(tx("one")), await mh.final(tx("two"))]
    expect(two).toMatchObject({ status: "confirmed", created: one.created })
    start(mh, "three")
    expect(await mh.final(tx("three"))).toMatchObject({ status: "confirmed", created: one.created })
    expect(calls(mh, Method.CREATE_SUBTHREAD)).toBe(1)
  })

  it("opens without a connection, and goes out with its messages once there is one", async () => {
    const mh = await boot()
    await goOffline(mh)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    await mh.until(() => mh.ui.list(6).length === 1, "the message in the window")
    goOnline(mh)
    expect(await mh.final(tx("reply"))).toMatchObject({ status: "confirmed", created: { chatId } })
    await mh.final(tx("101"))
    await mh.synced()
    expect(refused(mh)).toEqual([])
    expect(texts(mh, chatId)).toEqual(["Hello"])
  })

  it("goes on after a restart: the thread first, then its messages", async () => {
    const mh = await boot()
    await goOffline(mh)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    await mh.until(() => mh.ui.list(6).length === 1, "the message in the window")
    await mh.stop()

    await mh.start({ online: false })
    open(mh, chatId)
    await mh.until(() => mh.ui.list(6).length === 1, "the message, still waiting")
    expect(chat(mh, chatId)).toMatchObject({ title: "Look at this", parentChatId: PARENT })
    goOnline(mh)
    await mh.until(() => shown(mh)[0]?.[1] === "sent", "it was sent")
    await mh.synced()
    expect(refused(mh)).toEqual([])
    expect(texts(mh, chatId)).toEqual(["Hello"])
  })

  it("without an ID reserved ahead is made by the server first", async () => {
    const mh = await boot()
    mh.fail = ({ oneofKind }) => (oneofKind === "reserveChatIds" ? RpcError_Code.INTERNAL_ERROR : undefined)
    // The last of the IDs a new device gets are used up.
    for (const id of ["2", "3", "4"]) {
      mh.model.postMessage({ chatId: 10n, fromId: 2n, text: `Message ${id}` })
      await mh.synced()
      mh.intent(tx(`use${id}`), { kind: "createReplyThread", chatId: PARENT, messageId: id as MessageID })
      await mh.final(tx(`use${id}`))
    }
    start(mh)
    const result = await mh.final(tx("reply"))
    expect(result).toMatchObject({ status: "confirmed" })
    expect(mh.results(tx("reply"))).toEqual(["confirmed"])
    expect(mh.model.chats.has(BigInt(result.created!.chatId!))).toBe(true)
  })
})

const THEIRS = "900" as ChatID

/** Ada starts the thread while this device is away, and writes in it. */
const theirs = (mh: ModelHost) => {
  mh.model.startReplyThread(mh.model.chats.get(10n)!.messages.get(1n)!, { id: 900n })
  mh.model.postMessage({ chatId: 900n, fromId: 2n, text: "I was first" })
}

describe("a message somebody else answered first", () => {
  it("has one thread: everything written here goes there, in order and once", async () => {
    const mh = await boot(withMedia())
    await attachPhoto(mh)
    await goOffline(mh)
    theirs(mh)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    sendPhoto(mh, chatId, "102")
    write(mh, chatId, "103", "Last")
    mh.intent(tx("draft"), { kind: "saveDraft", chatId, text: "Half a", revision: 5 })
    await mh.until(() => mh.ui.list(6).length === 3 && draft(mh, chatId) === "Half a", "all of it here")

    goOnline(mh)
    expect(await mh.final(tx("reply"))).toMatchObject({ status: "confirmed", created: { chatId: THEIRS } })
    // The window that shows ours says where it went. What was typed last there goes along.
    await mh.until(() => mh.ui.window(6)?.replacedBy === THEIRS, "the other thread")
    expect(mh.ui.window(6)?.noAccess).toBeUndefined()
    open(mh, THEIRS, 7)
    await mh.until(() => mh.ui.list(8).length === 4, "all of it there")
    const own = ["101", "102", "103"]
    expect(ids(mh, 8).slice(1)).toEqual(own.map((clientKey) => sentMessageRowId(THEIRS, clientKey)))
    mh.intent(tx("late"), { kind: "saveDraft", chatId, text: "Half a thought", revision: 6 })
    await mh.final(tx("late"))
    for (const name of own) expect(await mh.final(tx(name))).toMatchObject({ status: "confirmed" })
    await mh.synced()
    expect(texts(mh, THEIRS)).toEqual(["I was first", "Hello", "A photo", "Last"])
    expect(shown(mh, 8)).toEqual([["I was first", "sent"], ["Hello", "sent"], ["A photo", "sent"], ["Last", "sent"]])
    expect(ids(mh, 8).slice(1)).toEqual(own.map((clientKey) => sentMessageRowId(THEIRS, clientKey)))
    expect(draft(mh, THEIRS)).toBe("Half a thought")
    expect(anchor(mh).replies).toMatchObject({ chatId: THEIRS })
    expect(chat(mh, chatId)).toBeUndefined()
    expect(refused(mh)).toEqual([])
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("keeps the draft that thread had, with what was written here after it", async () => {
    const mh = await boot()
    await goOffline(mh)
    theirs(mh)
    mh.intent(tx("theirs"), { kind: "saveDraft", chatId: THEIRS, text: "Kept", revision: 40 })
    const chatId = await reply(mh)
    mh.intent(tx("draft"), { kind: "saveDraft", chatId, text: "New", revision: 5 })
    await mh.final(tx("draft"))
    goOnline(mh)
    await mh.final(tx("reply"))
    open(mh, THEIRS, 7)
    await mh.until(() => draft(mh, THEIRS) !== undefined, "the draft")
    expect(draft(mh, THEIRS)).toBe("Kept\nNew")
    mh.intent(tx("late"), { kind: "saveDraft", chatId, text: "New words", revision: 6 })
    await mh.final(tx("late"))
    await mh.synced()
    expect(draft(mh, THEIRS)).toBe("Kept\nNew words")
  })

  it("has the files that waited in ours after its own, also when nobody looks and after a restart", async () => {
    const mh = await boot(withMedia())
    await goOffline(mh)
    theirs(mh)
    const chatId = await reply(mh)
    await wait(mh, "b".repeat(24), THEIRS, 2)
    await wait(mh, PHOTO, chatId, 1)
    goOnline(mh)
    await mh.final(tx("reply"))
    await waitsIn(mh, [["b".repeat(24), THEIRS], [PHOTO, THEIRS]])
    // One that was on its way to ours in the same moment.
    await wait(mh, "c".repeat(24), chatId, 9)
    await mh.stop()
    await mh.start()
    await waitsIn(mh, [["b".repeat(24), THEIRS], [PHOTO, THEIRS], ["c".repeat(24), THEIRS]])
  })

  it("takes a message sent to ours in the same moment", async () => {
    const mh = await boot()
    await goOffline(mh)
    theirs(mh)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    await mh.until(() => mh.ui.list(6).length === 1, "the message in the window")
    goOnline(mh)
    await mh.until(() => mh.ui.window(6)?.replacedBy === THEIRS, "the other thread")
    write(mh, chatId, "102", "Second")
    await mh.final(tx("102"))
    await mh.synced()
    expect(texts(mh, THEIRS)).toEqual(["I was first", "Hello", "Second"])
    expect(refused(mh)).toEqual([])
  })

  it("takes what was forwarded to ours, before and after it is known", async () => {
    const mh = await boot()
    const to: string[] = []
    mh.respond = (method, input) => {
      if (method !== Method.FORWARD_MESSAGES || input.oneofKind !== "forwardMessages") return undefined
      const { type } = input.forwardMessages.toPeerId!
      to.push(type.oneofKind === "chat" ? String(type.chat.chatId) : "")
      return { result: { oneofKind: "forwardMessages", forwardMessages: { updates: [] } } }
    }
    await goOffline(mh)
    theirs(mh)
    const chatId = await reply(mh)
    const forward = (name: string) => mh.intent(tx(name), { kind: "forwardMessages", chatId: PARENT, messageIds: [ANCHOR], toChatId: chatId })
    forward("before")
    goOnline(mh)
    await mh.until(() => mh.ui.window(6)?.replacedBy === THEIRS, "the other thread")
    forward("after")
    for (const name of ["before", "after"]) expect(await mh.final(tx(name))).toMatchObject({ status: "confirmed" })
    expect(to).toEqual([THEIRS, THEIRS])
  })

  it("a forward that went to theirs is not sent again after a restart, though its answer was lost", async () => {
    const mh = await boot()
    let forwards = 0
    mh.respond = (method) => {
      if (method !== Method.FORWARD_MESSAGES) return undefined
      forwards += 1
      return { result: { oneofKind: "forwardMessages", forwardMessages: { updates: [] } } }
    }
    await goOffline(mh)
    theirs(mh)
    const chatId = await reply(mh)
    mh.intent(tx("forward"), { kind: "forwardMessages", chatId: PARENT, messageIds: [ANCHOR], toChatId: chatId })
    await mh.until(() => mh.ui.result(tx("forward"))?.status === "accepted", "kept")
    mh.late("forwardMessages")
    goOnline(mh)
    await mh.until(() => forwards === 1, "went out")
    await mh.stop()
    await mh.start()
    await mh.synced()
    await mh.synced()
    expect(forwards).toBe(1)
  })

  it("sends no message that was deleted before its turn", async () => {
    const mh = await boot()
    await goOffline(mh)
    theirs(mh)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    write(mh, chatId, "102", "Second")
    await mh.until(() => mh.ui.list(6).length === 2, "both messages")
    // The first one is on its way for a while. The second waits for it, and still names our thread.
    mh.endpoint.takes = ({ oneofKind }) => (oneofKind === "sendMessage" ? 4_000 : 0)
    goOnline(mh)
    await mh.final(tx("reply"))
    await mh.time.advance(200)
    mh.intent(tx("delete"), { kind: "deleteMessages", chatId: THEIRS, messageIds: [], clientKeys: ["102"] })
    expect(await mh.final(tx("delete"))).toMatchObject({ status: "confirmed" })
    await mh.final(tx("101"))
    await mh.synced()
    expect(texts(mh, THEIRS)).toEqual(["I was first", "Hello"])
  })

  it("holds after a restart in between", async () => {
    const mh = await boot()
    await goOffline(mh)
    theirs(mh)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    write(mh, chatId, "102", "Second")
    await mh.until(() => mh.ui.list(6).length === 2, "both messages in the window")
    await mh.stop()
    await mh.start({ online: false })
    open(mh, chatId)
    await mh.until(() => mh.ui.list(6).length === 2, "both, still waiting")
    goOnline(mh)
    await mh.until(() => mh.ui.window(6)?.replacedBy === THEIRS, "the other thread")
    await mh.synced()
    await mh.synced()
    expect(texts(mh, THEIRS)).toEqual(["I was first", "Hello", "Second"])
    expect(refused(mh)).toEqual([])
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })
})

describe("a reply thread the server will not make", () => {
  it("goes when nothing was written in it, and its message is as before", async () => {
    const mh = await boot(withMedia())
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.MESSAGE_ID_INVALID : undefined)
    const chatId = await reply(mh)
    expect(await mh.final(tx("reply"))).toMatchObject({ status: "rejected", reason: "server" })
    await mh.synced()
    // A file picked for it in the same moment waits where the person goes.
    await wait(mh, PHOTO, chatId, 1)
    await waitsIn(mh, [[PHOTO, PARENT]])
    expect(anchor(mh).replies).toBeUndefined()
    expect(chat(mh, chatId)).toBeUndefined()
    // Where to go from there: the chat with the message.
    expect(mh.ui.window(6)).toMatchObject({ loading: "none", replacedBy: PARENT })
  })

  it("keeps what was written in it, in the sidebar: nothing else leads there", async () => {
    const mh = await boot()
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.MESSAGE_ID_INVALID : undefined)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    expect(await mh.final(tx("reply"))).toMatchObject({ status: "rejected" })
    await mh.synced()
    expect(shown(mh)).toEqual([["Hello", "failed"]])
    expect(mh.results(tx("101")).at(-1)).toBe("rejected")
    expect(inSidebar(mh, chatId)).toBe(true)
    expect(anchor(mh).replies).toBeUndefined()
  })

  it("goes with the last thing written in it, back to the chat with the message, also after a restart", async () => {
    const mh = await boot()
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.MESSAGE_ID_INVALID : undefined)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    write(mh, chatId, "102", "Second")
    await mh.final(tx("reply"))
    await mh.synced()
    mh.intent(tx("first"), { kind: "deleteMessages", chatId, messageIds: [], clientKeys: ["101"] })
    expect(await mh.final(tx("first"))).toMatchObject({ status: "confirmed" })
    expect(shown(mh)).toEqual([["Second", "failed"]])
    expect(inSidebar(mh, chatId)).toBe(true)
    await mh.stop()
    await mh.start()
    open(mh, chatId)
    await mh.synced()
    expect(shown(mh)).toEqual([["Second", "failed"]])
    mh.intent(tx("last"), { kind: "deleteMessages", chatId, messageIds: [], clientKeys: ["102"] })
    expect(await mh.final(tx("last"))).toMatchObject({ status: "confirmed" })
    await mh.synced()
    expect(inSidebar(mh, chatId)).toBe(false)
    expect(mh.ui.window(6)).toMatchObject({ loading: "none", replacedBy: PARENT })
  })

  it("gives back what comes when it has just gone", async () => {
    const mh = await boot()
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.MESSAGE_ID_INVALID : undefined)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    await mh.final(tx("reply"))
    mh.intent(tx("there"), { kind: "saveDraft", chatId: PARENT, text: "There", revision: 1 })
    mh.intent(tx("last"), { kind: "deleteMessages", chatId, messageIds: [], clientKeys: ["101"] })
    await mh.final(tx("last"))
    await mh.synced()
    const asked = mh.model.rpcLog.length
    // Its composer saves a moment after the last key.
    mh.ui.subscribeTo(8, { kind: "draft", chatId: PARENT })
    for (const [index, text] of ["and mo", "and more"].entries()) {
      mh.intent(tx(text), { kind: "saveDraft", chatId, text, revision: index + 5 })
      await mh.final(tx(text))
    }
    expect(draft(mh, PARENT)).toBe("There\nand more")
    // Another window had it open. That takes the message back.
    write(mh, chatId, "102", "Second")
    expect(await mh.final(tx("102"))).toMatchObject({ status: "rejected" })
    await mh.synced()
    expect(mh.model.rpcLog.length).toBe(asked)
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("closes from the sidebar with what was written in it, comes back, and can be deleted", async () => {
    const mh = await boot()
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.MESSAGE_ID_INVALID : undefined)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    await mh.final(tx("reply"))
    mh.intent(tx("draft"), { kind: "saveDraft", chatId, text: "and more", revision: 1 })
    await mh.final(tx("draft"))
    await mh.synced()
    const asked = mh.model.rpcLog.length
    // The server has no such thread: nobody asks it.
    mh.intent(tx("close"), { kind: "setDialogOpen", chatId, open: false })
    expect(await mh.final(tx("close"))).toMatchObject({ status: "confirmed" })
    expect(inSidebar(mh, chatId)).toBe(false)
    expect(shown(mh)).toEqual([["Hello", "failed"]])
    mh.intent(tx("keep"), { kind: "setDialogOpen", chatId, open: true })
    expect(await mh.final(tx("keep"))).toMatchObject({ status: "confirmed" })
    expect(inSidebar(mh, chatId)).toBe(true)
    mh.intent(tx("delete"), { kind: "deleteChat", chatId })
    expect(await mh.final(tx("delete"))).toMatchObject({ status: "confirmed" })
    await mh.synced()
    expect(inSidebar(mh, chatId)).toBe(false)
    expect(draft(mh, chatId)).toBeUndefined()
    // What was typed in it goes with it.
    mh.ui.subscribeTo(8, { kind: "draft", chatId: PARENT })
    mh.intent(tx("late"), { kind: "saveDraft", chatId, text: "and more!", revision: 2 })
    await mh.final(tx("late"))
    expect(draft(mh, PARENT)).toBeUndefined()
    expect(await mh.disk.count("message_draft")).toBe(0)
    expect(mh.ui.window(6)).toMatchObject({ loading: "none", replacedBy: PARENT })
    expect(mh.model.rpcLog.length).toBe(asked)
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("keeps a photo that was sent in it, also when it is told after a restart", async () => {
    const mh = await boot(withMedia())
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.MESSAGE_ID_INVALID : undefined)
    await attachPhoto(mh)
    await goOffline(mh)
    const chatId = await reply(mh)
    sendPhoto(mh, chatId, "101")
    await mh.until(() => mh.ui.list(6).length === 1, "the photo in the window")
    await mh.stop()
    await mh.start({ online: false })
    open(mh, chatId)
    goOnline(mh)
    await mh.until(() => shown(mh)[0]?.[1] === "failed", "it says that it was not sent")
    await mh.synced()
    expect(shown(mh)).toEqual([["A photo", "failed"]])
    expect(chat(mh, chatId)).toBeDefined()
  })

  it("says so of a photo that was still on its way", async () => {
    const mh = await boot(withMedia())
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.MESSAGE_ID_INVALID : undefined)
    await attachPhoto(mh)
    const chatId = await reply(mh)
    sendPhoto(mh, chatId, "101")
    expect(await mh.final(tx("reply"))).toMatchObject({ status: "rejected" })
    expect(await mh.final(tx("101"))).toMatchObject({ status: "rejected" })
    await mh.synced()
    expect(shown(mh)).toEqual([["A photo", "failed"]])
    expect(inSidebar(mh, chatId)).toBe(true)
  })

  it.each([
    ["RATE_LIMIT", false],
    ["INTERNAL_ERROR", false],
    ["INTERNAL_ERROR", true],
  ] as const)("is asked for again when its message is sent again (%s, somebody else was first meanwhile: %s)", async (code, other) => {
    const mh = await boot(withMedia())
    let left = 1
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" && left-- > 0 ? RpcError_Code[code] : undefined)
    await attachPhoto(mh)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    sendPhoto(mh, chatId, "102")
    await mh.final(tx("reply"))
    await mh.until(() => shown(mh).length === 2 && shown(mh).every(([, state]) => state === "failed"), "both not sent")
    if (other) theirs(mh)

    mh.intent(tx("again"), { kind: "retrySend", chatId, clientKey: "102" })
    expect((await mh.final(tx("again"))).status).toBe("confirmed")
    mh.intent(tx("text"), { kind: "retrySend", chatId: other ? THEIRS : chatId, clientKey: "101" })
    expect((await mh.final(tx("text"))).status).toBe("confirmed")
    await mh.synced()
    const made = other ? THEIRS : chatId
    expect(texts(mh, made).slice(-2)).toEqual(["A photo", "Hello"])
    expect(calls(mh, Method.CREATE_SUBTHREAD)).toBe(2)
    expect(anchor(mh).replies).toMatchObject({ chatId: made })
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    if (other) expect(mh.ui.window(6)?.replacedBy).toBe(THEIRS)
  })

  it("stays refused when it is refused again", async () => {
    const mh = await boot()
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" ? RpcError_Code.INTERNAL_ERROR : undefined)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    await mh.final(tx("101"))
    mh.intent(tx("again"), { kind: "retrySend", chatId, clientKey: "101" })
    expect((await mh.final(tx("again"))).status).toBe("rejected")
    await mh.synced()
    expect(shown(mh)).toEqual([["Hello", "failed"]])
    expect(calls(mh, Method.CREATE_SUBTHREAD)).toBe(2)
  })

  it("is made under another ID when only the reserved one is refused", async () => {
    const mh = await boot()
    // Reserved IDs last a week: one can run out while the device is away.
    mh.fail = (input) =>
      input.oneofKind === "createSubthread" && input.createSubthread.reservedChatId !== undefined ? RpcError_Code.BAD_REQUEST : undefined
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    const result = await mh.final(tx("reply"))
    expect(result.status).toBe("confirmed")
    const made = result.created!.chatId!
    expect(made).not.toBe(chatId)
    await mh.final(tx("101"))
    await mh.synced()
    expect(texts(mh, made)).toEqual(["Hello"])
    expect(mh.ui.window(6)?.replacedBy).toBe(made)
    expect(anchor(mh).replies).toMatchObject({ chatId: made })
  })
})

describe("a refused thread's messages sent again", () => {
  it("ask for the thread once, however many are resent in one moment", async () => {
    const mh = await boot()
    let asked = 0
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" && [1, 3].includes(++asked) ? RpcError_Code.RATE_LIMIT : undefined)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    write(mh, chatId, "102", "World")
    await mh.final(tx("101"))
    await mh.final(tx("102"))
    mh.intent(tx("a"), { kind: "retrySend", chatId, clientKey: "101" })
    mh.intent(tx("b"), { kind: "retrySend", chatId, clientKey: "102" })
    expect([(await mh.final(tx("a"))).status, (await mh.final(tx("b"))).status]).toEqual(["confirmed", "confirmed"])
    await mh.synced()
    expect(asked).toBe(2)
    expect(anchor(mh).replies).toBeDefined()
    write(mh, chatId, "103", "Later")
    expect((await mh.final(tx("103"))).status).toBe("confirmed")
  })

  it("say that the disk is full when it is", async () => {
    const mh = await boot()
    let left = 1
    mh.fail = ({ oneofKind }) => (oneofKind === "createSubthread" && left-- > 0 ? RpcError_Code.RATE_LIMIT : undefined)
    const chatId = await reply(mh)
    write(mh, chatId, "101", "Hello")
    await mh.final(tx("101"))
    mh.disk.failNextWrite = Object.assign(new Error("full"), { name: "QuotaExceededError" })
    mh.intent(tx("a"), { kind: "retrySend", chatId, clientKey: "101" })
    expect(await mh.final(tx("a"))).toMatchObject({ status: "rejected", reason: "storageFull" })
  })
})
