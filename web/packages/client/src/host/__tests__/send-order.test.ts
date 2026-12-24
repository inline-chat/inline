/** The messages of one chat land in the order they were sent, whatever order the server gets to them in. */
import { Method } from "@inline-chat/protocol/core"
import { newClientKey, type AttachmentId, type MessageRow } from "@inline/core-protocol"
import { mediaSendIntents } from "@inline/core-protocol/media-sends"
import { chatId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { PART_SIZE } from "../../media"
import { testBytes } from "../../media/testing/transfer-server"
import { LANE_ANSWER_WAIT_MS } from "../../realtime/transactions/transactions"
import { MediaModelHost } from "./media-host"
import { ModelHost } from "./model-host"

let attachments = 0
const attachmentId = (): AttachmentId => (++attachments).toString(16).padStart(24, "a")

const design = chatId(10)
const random = chatId(11)

let running: ModelHost | undefined
afterEach(async () => {
  await running?.dispose()
  running = undefined
})

const boot = async <Host extends ModelHost>(host: Host, options: { online?: boolean } = {}) => {
  running = host
  host.model.addUser(2n, "Ada")
  host.model.addChat({ id: 10n, participants: [2n] })
  host.model.addChat({ id: 11n, participants: [2n] })
  await host.seedDisk()
  await host.start(options)
  host.endpoint.sideBySide = true
  host.ui.subscribeTo(3, { kind: "chatWindow", chatId: design, anchor: "latest" })
  await host.synced()
  return host
}

const say = (host: ModelHost, text: string, chat = design, clientKey: string = newClientKey()) => {
  host.intent(text, { kind: "sendText", chatId: chat, text, clientKey })
  return clientKey
}
const landed = (host: ModelHost, chat = 10n) => [...host.model.chats.get(chat)!.messages.values()].map((message) => message.text ?? "")
const goOnline = (host: ModelHost) => host.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
const sendCalls = (host: ModelHost) => host.model.rpcLog.filter((entry) => entry.method === Method.SEND_MESSAGE).length

describe("messages of one chat", () => {
  it("written offline land in the order they were written; two chats do not wait for each other", async () => {
    const host = await boot(new ModelHost(), { online: false })
    for (const text of ["one", "two", "three"]) say(host, text)
    say(host, "elsewhere", random)
    // Both chats have a message on its way at once.
    let atOnce = 0
    let most = 0
    host.endpoint.beforeRpc = () => void (atOnce = 0)
    host.transport.onClientMessage((message) => {
      if (message.body.oneofKind === "rpcCall" && message.body.rpcCall.method === Method.SEND_MESSAGE) most = Math.max(most, ++atOnce)
    })
    goOnline(host)
    for (const text of ["one", "two", "three", "elsewhere"]) expect((await host.final(text)).status).toBe("confirmed")
    expect(landed(host)).toEqual(["one", "two", "three"])
    expect(landed(host, 11n)).toEqual(["elsewhere"])
    expect(most).toBe(2)
    expect(host.ui.rows(3).map((row) => (row as MessageRow).text)).toEqual(["one", "two", "three"])
  })

  it("the ones a restart finds in the outbox keep their order, before what is written next", async () => {
    const host = await boot(new ModelHost(), { online: false })
    for (const text of ["one", "two"]) say(host, text)
    await host.until(() => host.ui.result("two")?.status === "accepted", "accepted")
    await host.stop()
    await host.start({ online: false })
    host.endpoint.sideBySide = true
    say(host, "three")
    await host.until(() => host.ui.result("three")?.status === "accepted", "accepted")
    goOnline(host)
    await host.until(() => landed(host).length === 3, "all sent")
    expect(landed(host)).toEqual(["one", "two", "three"])
  })

  it("one the server refuses, and one taken back, let the next go", async () => {
    const host = await boot(new ModelHost(), { online: false })
    host.fail = (input) => (input.oneofKind === "sendMessage" && input.sendMessage.message === "refused" ? 1 : undefined)
    say(host, "refused")
    const dropped = say(host, "taken back")
    say(host, "last")
    await host.until(() => host.ui.result("last")?.status === "accepted", "accepted")
    host.intent("drop", { kind: "deleteMessages", chatId: design, messageIds: [], clientKeys: [dropped] })
    expect((await host.final("drop")).status).toBe("confirmed")
    goOnline(host)
    expect((await host.final("last")).status).toBe("confirmed")
    expect((await host.final("refused")).status).toBe("rejected")
    expect(landed(host)).toEqual(["last"])
  })

  it("one the server never answers holds up the next for a moment only", async () => {
    const host = await boot(new ModelHost())
    let lose = true
    host.endpoint.interceptor = (frame) => {
      const result = frame.message.body.oneofKind === "rpcResult" ? frame.message.body.rpcResult.result : undefined
      if (!lose || result?.oneofKind !== "sendMessage") return "deliver"
      lose = false
      return "drop"
    }
    say(host, "one")
    say(host, "two")
    await host.time.advance(LANE_ANSWER_WAIT_MS - 1_000)
    expect(landed(host)).toEqual(["one"])
    await host.time.advance(2_000)
    expect(landed(host)).toEqual(["one", "two"])
    expect((await host.final("two")).status).toBe("confirmed")
  })

  it("sent on a connection that was dead land in the order they were sent", async () => {
    const host = await boot(new ModelHost())
    host.transport.silence()
    for (const text of ["one", "two", "three"]) say(host, text)
    await host.until(() => host.ui.core(1)?.connection !== "connected", "noticed")
    for (const text of ["one", "two", "three"]) expect((await host.final(text)).status).toBe("confirmed")
    expect(landed(host)).toEqual(["one", "two", "three"])
  })

  it("a connection lost with one unanswered sends it again first", async () => {
    const host = await boot(new ModelHost())
    let lose = true
    host.endpoint.interceptor = (frame) => {
      const result = frame.message.body.oneofKind === "rpcResult" ? frame.message.body.rpcResult.result : undefined
      if (!lose || result?.oneofKind !== "sendMessage") return "deliver"
      lose = false
      return "drop-and-disconnect"
    }
    for (const text of ["one", "two", "three"]) say(host, text)
    for (const text of ["one", "two", "three"]) expect((await host.final(text)).status).toBe("confirmed")
    expect(landed(host)).toEqual(["one", "two", "three"])
  })
})

describe("a message with a file", () => {
  const attach = async (host: MediaModelHost, id: AttachmentId, name: string) => {
    // Two parts: a one-part file goes inside the call that creates the upload.
    const file = new File([testBytes(PART_SIZE + 10, attachments) as Uint8Array<ArrayBuffer>], name, { type: "application/pdf" })
    host.intent(`attach-${id}`, { kind: "attachFile", attachmentId: id, file, fileName: name, mimeType: file.type })
    expect((await host.final(`attach-${id}`)).status).toBe("confirmed")
  }
  const sendFile = (host: ModelHost, id: AttachmentId, text: string) => {
    const clientKey = newClientKey()
    host.intent(text, mediaSendIntents({ chatId: design, text, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    return clientKey
  }

  it("goes before the text written after it, however long it uploads, and after the one before it", async () => {
    const host = await boot(new MediaModelHost())
    host.transfers.fault({ method: Method.FINISH_UPLOAD, kind: "hold-before" })
    const id = attachmentId()
    await attach(host, id, "plan.pdf")
    say(host, "before")
    sendFile(host, id, "the plan")
    say(host, "what do you think?")
    await host.until(() => host.transfers.held().length === 1, "still uploading")
    await host.time.advance(LANE_ANSWER_WAIT_MS + 5_000)
    expect(landed(host)).toEqual(["before"])
    host.transfers.held()[0]!.release()
    expect((await host.final("what do you think?")).status).toBe("confirmed")
    expect(landed(host)).toEqual(["before", "the plan", "what do you think?"])
  })

  it("keeps its place over a restart", async () => {
    const host = await boot(new MediaModelHost())
    host.transfers.fault({ method: Method.FINISH_UPLOAD, kind: "hold-before" })
    const id = attachmentId()
    await attach(host, id, "plan.pdf")
    sendFile(host, id, "the plan")
    say(host, "what do you think?")
    await host.until(() => host.transfers.held().length === 1, "still uploading")
    await host.until(() => host.ui.result("what do you think?")?.status === "accepted", "accepted")
    await host.stop()
    await host.start()
    host.endpoint.sideBySide = true
    await host.until(() => landed(host).length === 2, "both sent")
    expect(landed(host)).toEqual(["the plan", "what do you think?"])
  })

  it("also among texts sent in the same moment", async () => {
    const host = await boot(new MediaModelHost(), { online: false })
    const id = attachmentId()
    await attach(host, id, "plan.pdf")
    say(host, "before")
    sendFile(host, id, "the plan")
    say(host, "after")
    await host.until(() => host.ui.result("after")?.status === "accepted", "accepted")
    await host.stop()
    await host.start({ sideBySide: true })
    await host.until(() => landed(host).length === 3, "all sent")
    expect(landed(host)).toEqual(["before", "the plan", "after"])
  })

  it("lets the next go when its upload fails, and when it is deleted while it waits its turn", async () => {
    const host = await boot(new MediaModelHost())
    const [slow, ready] = [attachmentId(), attachmentId()]
    host.transfers.fault({ method: Method.FINISH_UPLOAD, kind: "hold-before" })
    await attach(host, slow, "slow.pdf")
    await host.until(() => host.transfers.held().length === 1, "still uploading")
    await attach(host, ready, "ready.pdf")
    const first = sendFile(host, slow, "slow")
    const second = sendFile(host, ready, "uploaded, waiting")
    say(host, "last")
    await host.time.advance(5_000)
    expect(landed(host)).toEqual([])
    // Uploaded and waiting: nothing of it reaches the server.
    host.intent("drop-second", { kind: "deleteMessages", chatId: design, messageIds: [], clientKeys: [second] })
    expect((await host.final("drop-second")).status).toBe("confirmed")
    host.intent("drop-first", { kind: "deleteMessages", chatId: design, messageIds: [], clientKeys: [first] })
    expect((await host.final("drop-first")).status).toBe("confirmed")
    expect((await host.final("last")).status).toBe("confirmed")
    expect(landed(host)).toEqual(["last"])
    expect(sendCalls(host)).toBe(1)
  })
})
