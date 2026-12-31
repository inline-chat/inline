import { createChatText, createComposerController, type SendOutcome, type SendRequest } from "@inline/composer"
import { ATTACHMENT_PREVIEW_MAX_BYTES, type AttachmentInfo, type MessageRow, rowKey, sentMessageRowId } from "@inline/core-protocol"
import { type ChatID, messageId, type UserID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { fakeBlobUrls, scriptedCore } from "../media/test-support"
import { type AttachmentProber, serialProber } from "./attachment-probe"
import { createAttachmentDrafts, createComposerAttachments, followUploadActivity, withAttachments } from "./attachments"
import { createComposerModel } from "./model"

const chat = "7" as ChatID
const me = "9" as UserID

const file = (name: string, type: string, bytes = 1_000): File =>
  new File([new Uint8Array(Math.min(bytes, 16))], name, { type }) as File

/** A file whose `size` claims more bytes than it holds (limits without allocating them). */
const sized = (name: string, size: number): File => {
  const real = file(name, "video/mp4")
  Object.defineProperty(real, "size", { value: size })
  return real
}

const photoInfo = (name = "a.jpg"): AttachmentInfo => ({
  kind: "photo",
  fileName: name,
  mimeType: "image/jpeg",
  size: 900,
  width: 800,
  height: 600,
  preview: new Uint8Array([1, 2, 3]),
})

const setup = () => {
  const core = scriptedCore()
  const urls = fakeBlobUrls()
  let nextId = 0
  let nextKey = 100
  const attachments = createComposerAttachments({
    client: core.client,
    chatId: chat,
    userId: me,
    urls,
    clock: core.time,
    newAttachmentId: () => (++nextId).toString(16).padStart(24, "0"),
    newClientKey: () => String(++nextKey),
    placeRows: (row) => ({ row }),
    prober: false,
  })
  const attachSub = (id: string) =>
    core.mediaSubs((ref) => ref.kind === "attachment" && ref.attachmentId === id)[0]?.sub
  /** The core staged it: `attachFile` confirmed, its resource has info and maybe upload. */
  const stage = async (id: string, info: AttachmentInfo = photoInfo(), upload?: { sent: number; total: number }) => {
    const tx = core.intents("attachFile").find(({ intent }) => intent.attachmentId === id)!.tx
    core.media(attachSub(id)!, {
      state: "ready",
      blob: new Blob([new Uint8Array(4)]),
      attachment: info,
      upload: { state: upload ? "uploading" : "staged", sentBytes: upload?.sent ?? 0, totalBytes: upload?.total ?? info.size },
    })
    core.settle(tx, "confirmed")
    await core.flush()
  }
  const request = (text: string, extra: Partial<SendRequest> = {}): SendRequest => ({
    kind: "send",
    text,
    entities: [],
    revision: 3,
    ...extra,
  })
  const ids = () => attachments.items.peek().map((item) => item.id)
  return { core, urls, attachments, attachSub, stage, request, ids }
}

describe("composer attachments: adding", () => {
  it("hands each file to the core at once and follows its progress", async () => {
    const { core, urls, attachments, stage, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg"), file("notes.pdf", "application/pdf")])
    const [photoId, pdfId] = ids()
    const posted = core.intents("attachFile").map(({ intent }) => intent)
    expect(posted.map((intent) => [intent.attachmentId, intent.fileName, intent.mimeType])).toEqual([
      [photoId, "a.jpg", "image/jpeg"],
      [pdfId, "notes.pdf", "application/pdf"],
    ])
    expect(posted[0]!.file).toBeInstanceOf(Blob)
    expect(core.mediaSubs().map((sub) => sub.ref)).toEqual([
      { kind: "attachment", attachmentId: photoId },
      { kind: "attachment", attachmentId: pdfId },
    ])
    const [photo, pdf] = attachments.items.peek()
    expect(photo!.kind).toBe("image")
    expect(photo!.thumbnailUrl.peek()).toBe(urls.created[0])
    expect(pdf!.kind).toBe("file")
    expect(pdf!.thumbnailUrl.peek()).toBeUndefined()
    expect(photo!.status.peek()).toEqual({ phase: "staging" })

    await stage(photoId!, photoInfo(), { sent: 300, total: 900 })
    expect(photo!.status.peek()).toEqual({ phase: "uploading", fraction: 1 / 3 })
    core.media(core.mediaSubs()[0]!.sub, {
      state: "ready",
      attachment: photoInfo(),
      upload: { state: "complete", sentBytes: 900, totalBytes: 900 },
    })
    expect(photo!.status.peek()).toEqual({ phase: "uploaded" })
    expect(attachments.hasAttachments.peek()).toBe(true)
  })

  it("never previews SVG or other non-raster files through an object URL", () => {
    const { urls, attachments } = setup()
    attachments.add([file("logo.svg", "image/svg+xml"), file("page.html", "text/html"), file("b.png", "image/png")])
    expect(attachments.items.peek().map((item) => item.thumbnailUrl.peek() === undefined)).toEqual([true, true, false])
    expect(urls.created).toHaveLength(1)
  })

  it("remove revokes the thumbnail, stops following it and discards it in the core after it was staged", async () => {
    const { core, urls, attachments, stage, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg")])
    const [id] = ids()
    attachments.remove(id!)
    expect(attachments.items.peek()).toEqual([])
    expect(urls.live.size).toBe(0)
    expect(core.mediaSubs()).toHaveLength(0)
    await core.flush()
    expect(core.intents("discardAttachment")).toHaveLength(0)
    const tx = core.intents("attachFile")[0]!.tx
    core.settle(tx, "confirmed")
    await core.flush()
    expect(core.intents("discardAttachment").map(({ intent }) => intent.attachmentId)).toEqual([id])
    void stage
  })
})

describe("composer attachments: failure and retry", () => {
  it("a refused attachFile shows why; retry hands the same file to the core under a new ID", async () => {
    const { core, urls, attachments, ids } = setup()
    const picked = file("a.jpg", "image/jpeg")
    attachments.add([picked])
    const [first] = ids()
    core.settle(core.intents("attachFile")[0]!.tx, "rejected", "storageFull")
    await core.flush()
    expect(attachments.items.peek()[0]!.status.peek()).toEqual({
      phase: "failed",
      message: "Not enough storage on this device to attach this file.",
    })
    attachments.retry(first!)
    await core.flush()
    const [second] = ids()
    expect(second).not.toBe(first)
    const attached = core.intents("attachFile")
    expect(attached).toHaveLength(2)
    expect(attached[1]!.intent.file).toBe(picked)
    expect(core.intents("discardAttachment").map(({ intent }) => intent.attachmentId)).toEqual([first])
    // One thumbnail alive: the retried item's.
    expect(urls.live.size).toBe(1)
  })

  it("a failed upload shows as failed and can be retried", async () => {
    const { core, attachments, stage, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg")])
    const [id] = ids()
    await stage(id!)
    core.media(core.mediaSubs()[0]!.sub, {
      state: "ready",
      attachment: photoInfo(),
      upload: { state: "failed", sentBytes: 0, totalBytes: 900, retryable: true },
    })
    expect(attachments.items.peek()[0]!.status.peek()).toEqual({ phase: "failed", message: "Couldn’t upload. Try again." })
    attachments.retry(id!)
    expect(ids()[0]).not.toBe(id)
    expect(core.intents("attachFile")).toHaveLength(2)
  })
})

describe("composer attachments: sending", () => {
  it("sends one attachment with the text as its caption and its optimistic row, then clears the strip", async () => {
    const { core, urls, attachments, stage, request, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg")])
    const [id] = ids()
    await stage(id!)
    const outcome = attachments.send(request("look", { replyTo: { messageId: messageId("55") } }))
    await core.flush()
    const [sent] = core.intents("sendMedia")
    expect(sent!.intent).toMatchObject({ kind: "sendMedia", chatId: chat, attachmentId: id, text: "look", replyToMessageId: "55", clientKey: "101" })
    // The optimistic row is in the store before the core answers, with its final size.
    const row = core.client.store.peekRow(rowKey("message", sentMessageRowId(chat, "101"))) as MessageRow
    expect(row.upload?.attachmentId).toBe(id)
    expect(row.media).toMatchObject({ kind: "photo", photo: { sizes: [{ width: 800, height: 600 }] } })
    expect(row.text).toBe("look")
    // Not cleared until the core accepts.
    expect(attachments.items.peek()).toHaveLength(1)
    core.settle(sent!.tx, "accepted")
    expect(await outcome).toEqual({ status: "accepted" })
    expect(attachments.items.peek()).toEqual([])
    expect(urls.live.size).toBe(0)
    // Its upload is still running: followed (for the upload activity) until it ends, then released.
    expect(core.mediaSubs()).toHaveLength(1)
    core.media(core.mediaSubs()[0]!.sub, { state: "ready", blob: new Blob([new Uint8Array(4)]), upload: { state: "complete", sentBytes: 900, totalBytes: 900 } })
    expect(core.mediaSubs()).toHaveLength(0)
    expect(core.intents("discardAttachment")).toHaveLength(0)
  })

  it("says when the messages are in the list: once, with every row there, before the core answers, and never when nothing is sent", async () => {
    const { core, attachments, stage, request, ids } = setup()
    const shown: number[] = []
    const onShown = () => {
      const keys = ["101", "102"].map((key) => rowKey("message", sentMessageRowId(chat, key)))
      shown.push(keys.filter((key) => core.client.store.peekRow(key)).length)
    }
    expect(await attachments.send({ ...request(""), onShown })).toMatchObject({ status: "rejected" })
    attachments.add([file("a.jpg", "image/jpeg"), file("b.pdf", "application/pdf")])
    const outcome = attachments.send({ ...request(""), onShown })
    await core.flush()
    expect(shown).toEqual([])
    for (const id of ids()) await stage(id)
    await core.flush()
    expect(shown).toEqual([2])
    for (const { tx } of core.intents("sendMedia")) core.settle(tx, "accepted")
    expect(await outcome).toEqual({ status: "accepted" })
    expect(shown).toEqual([2])
  })

  it("sends three attachments as three messages, in order, the text and reply on the first only", async () => {
    const { core, attachments, stage, request, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg"), file("b.jpg", "image/jpeg"), file("c.pdf", "application/pdf")])
    const order = ids()
    await stage(order[0]!, photoInfo("a.jpg"))
    await stage(order[1]!, photoInfo("b.jpg"))
    await stage(order[2]!, { kind: "document", fileName: "c.pdf", mimeType: "application/pdf", size: 2_000 })
    const outcome = attachments.send(request("three things", { replyTo: { messageId: messageId("8") } }))
    await core.flush()
    const sends = core.intents("sendMedia")
    expect(sends.map(({ intent }) => intent.attachmentId)).toEqual(order)
    expect(sends.map(({ intent }) => intent.text)).toEqual(["three things", undefined, undefined])
    expect(sends.map(({ intent }) => intent.replyToMessageId)).toEqual(["8", undefined, undefined])
    expect(new Set(sends.map(({ intent }) => intent.clientKey)).size).toBe(3)
    // The first send's commit consumes the draft (its revision), as a text send does.
    expect(sends.map(({ intent }) => intent.draftRevision)).toEqual([3, undefined, undefined])
    // Each optimistic row carries its intent's `tx`: the same row the core shows from the outbox.
    for (const { intent, tx } of sends) {
      const row = core.client.store.peekRow(rowKey("message", sentMessageRowId(chat, intent.clientKey))) as MessageRow
      expect(row.tx).toBe(tx)
    }
    for (const { tx } of sends) core.settle(tx, "accepted")
    expect(await outcome).toEqual({ status: "accepted" })
    expect(attachments.items.peek()).toEqual([])
  })

  it("a rejected send keeps the attachments and the text; sending again reuses the client keys", async () => {
    const { core, attachments, stage, request, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg"), file("b.jpg", "image/jpeg")])
    for (const id of ids()) await stage(id)
    const first = attachments.send(request("hi"))
    await core.flush()
    const sends = core.intents("sendMedia")
    for (const { tx } of sends) core.settle(tx, "rejected", "storageFull")
    expect(await first).toEqual({ status: "rejected", reason: "storageFull" })
    expect(attachments.items.peek()).toHaveLength(2)
    const again = attachments.send(request("hi"))
    await core.flush()
    const resent = core.intents("sendMedia").slice(2)
    expect(resent.map(({ intent }) => intent.clientKey)).toEqual(sends.map(({ intent }) => intent.clientKey))
    for (const { tx } of resent) core.settle(tx, "accepted")
    expect(await again).toEqual({ status: "accepted" })
  })

  it("a message sent while the files are on their way with another goes as text, once they are gone", async () => {
    const { core, attachments, stage, request, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg")])
    await stage(ids()[0]!)
    const texts: string[] = []
    const send = attachments.wrapSend((sent) => {
      texts.push(sent.text)
      return { status: "accepted" }
    })
    // The chat was left and opened again: its new composer knows nothing of the first send.
    const first = send(request("look"))
    const second = send(request("more"))
    const third = send(request("and more"))
    await core.flush()
    expect(texts).toEqual([])
    core.settle(core.intents("sendMedia")[0]!.tx, "accepted")
    expect(await Promise.all([first, second, third])).toEqual([{ status: "accepted" }, { status: "accepted" }, { status: "accepted" }])
    expect(core.intents("sendMedia").map(({ intent }) => intent.text)).toEqual(["look"])
    expect(texts).toEqual(["more", "and more"])
  })

  it("when only later attachments are refused, the text is sent and they stay with a note", async () => {
    const { core, attachments, stage, request, ids } = setup()
    attachments.add([file("a.jpg", "image/jpeg"), file("b.jpg", "image/jpeg")])
    const [a, b] = ids()
    for (const id of ids()) await stage(id)
    const outcome = attachments.send(request("caption"))
    await core.flush()
    const [one, two] = core.intents("sendMedia")
    core.settle(one!.tx, "accepted")
    core.settle(two!.tx, "rejected", "invalid")
    expect(await outcome).toEqual({ status: "accepted" })
    expect(ids()).toEqual([b])
    expect(attachments.notice.peek()).toBe("1 attachment couldn’t be sent. It is still here.")
    void a
  })

  it("refuses to send while an attachment failed to stage, without posting anything", async () => {
    const { core, attachments, request } = setup()
    attachments.add([file("a.jpg", "image/jpeg")])
    core.settle(core.intents("attachFile")[0]!.tx, "rejected", "invalid")
    await core.flush()
    expect(await attachments.send(request(""))).toEqual({ status: "rejected", reason: "attachmentFailed" })
    expect(core.intents("sendMedia")).toHaveLength(0)
  })

  it("gives up waiting for the core to describe an attachment", async () => {
    const { core, attachments, request } = setup()
    attachments.add([file("a.jpg", "image/jpeg")])
    core.settle(core.intents("attachFile")[0]!.tx, "confirmed")
    await core.flush()
    const outcome = attachments.send(request(""))
    await core.flush()
    core.time.advance(15_000)
    expect(await outcome).toEqual({ status: "rejected", reason: "attachmentNotReady" })
  })
})

describe("composer attachments: limits", () => {
  it("refuses files over the server's limit, empty files, saying so, and takes any number of the others", () => {
    const { core, attachments } = setup()
    attachments.add([sized("huge.mov", 500_000_001)])
    expect(attachments.notice.peek()).toBe("“huge.mov” is too large. The upload limit is 500 MB.")
    attachments.add([file("a.jpg", "image/jpeg"), new File([], "empty.txt"), ...Array.from({ length: 40 }, (_, index) => file(`${index}.jpg`, "image/jpeg"))])
    expect(attachments.notice.peek()).toBe("“empty.txt” is empty.")
    expect(attachments.items.peek()).toHaveLength(41)
    expect(core.intents("attachFile")).toHaveLength(41)
    attachments.add([sized("x.mov", 600_000_000), sized("y.mov", 600_000_000)])
    expect(attachments.notice.peek()).toBe("2 files are too large. The upload limit is 500 MB.")
    attachments.dismissNotice()
    expect(attachments.notice.peek()).toBeNull()
  })

  it("stops telling about refused files once a message was sent, with or without files", async () => {
    const { core, attachments, stage, ids, request } = setup()
    let answer: SendOutcome = { status: "rejected", reason: "storageFull" }
    const send = attachments.wrapSend(() => answer)
    attachments.add([new File([], "empty.txt")])
    await send(request("hello"))
    expect(attachments.notice.peek()).toBe("“empty.txt” is empty.")
    answer = { status: "accepted" }
    await send(request("hello"))
    expect(attachments.notice.peek()).toBeNull()

    attachments.add([new File([], "empty.txt"), file("a.jpg", "image/jpeg")])
    await stage(ids()[0]!, photoInfo(), { sent: 900, total: 900 })
    const sending = send(request("look"))
    await core.flush()
    expect(attachments.notice.peek()).not.toBeNull()
    core.settle(core.intents("sendMedia")[0]!.tx, "accepted")
    expect(await sending).toEqual({ status: "accepted" })
    expect(attachments.notice.peek()).toBeNull()
  })

  it("refuses a folder in words, and takes the files beside it", () => {
    const { attachments } = setup()
    attachments.add([new File([], "Designs", { type: "inode/directory" }), file("a.jpg", "image/jpeg")])
    expect(attachments.notice.peek()).toBe("Folders can’t be attached. Drop the files inside instead.")
    expect(attachments.items.peek().map((item) => item.fileName)).toEqual(["a.jpg"])
  })
})

describe("composer attachments: in the composer", () => {
  it("makes the composer sendable with no text, sends through the core, clears after acceptance, and leaves edits to text", async () => {
    const { core, attachments, stage, ids } = setup()
    const textSends: SendRequest[] = []
    const model = createComposerModel(
      withAttachments(
        {
          clock: core.time,
          safeUrl: (url) => url,
          send: (request) => {
            textSends.push(request)
            return { status: "accepted" }
          },
        },
        attachments,
      ),
    )
    expect(model.composer.canSend.peek()).toBe(false)
    model.composer.pasteFiles([file("a.jpg", "image/jpeg")])
    expect(model.composer.canSend.peek()).toBe(true)
    await stage(ids()[0]!)
    model.composer.insertText("caption")
    const sending = model.composer.send()
    await core.flush()
    expect(model.composer.doc.peek().text).toBe("caption")
    core.settle(core.intents("sendMedia")[0]!.tx, "accepted")
    expect(await sending).toBe(true)
    expect(model.composer.doc.peek().text).toBe("")
    expect(textSends).toEqual([])
    // With no attachments, text goes the usual way.
    model.composer.insertText("plain")
    await model.composer.send()
    expect(textSends.map((request) => request.text)).toEqual(["plain"])
    model.dispose()
  })

  it("while editing a message, as on the Mac: a pasted or dropped file joins the strip, Save edits only, the file waits for the next send", async () => {
    // Mac: `GlassComposeAppKit.handleAttachments` and `handleFileDrop` check only
    // `canMutateDraft` (true in a chat while editing); `send()` with
    // `editingMsgId` sends `editMessage` and leaves the attachments in the draft.
    const { core, attachments, stage, ids } = setup()
    const textSends: SendRequest[] = []
    const model = createComposerModel(
      withAttachments(
        {
          clock: core.time,
          safeUrl: (url) => url,
          send: (request) => {
            textSends.push(request)
            return { status: "accepted" }
          },
        },
        attachments,
      ),
    )
    model.composer.startEdit({ messageId: messageId("40") }, { text: "old" })
    // Pasted on the editor (the binding hands files to pasteFiles) and dropped on it (the same path).
    model.composer.pasteFiles([file("a.jpg", "image/jpeg")])
    model.composer.pasteFiles([file("b.pdf", "application/pdf")])
    expect(attachments.items.peek().map((item) => item.fileName)).toEqual(["a.jpg", "b.pdf"])
    // An edit with no text cannot be saved because of attachments.
    model.composer.selectAll()
    model.composer.deleteSelection()
    expect(model.composer.canSend.peek()).toBe(false)
    model.composer.insertText("new")
    expect(await model.composer.send()).toBe(true)
    expect(textSends).toEqual([expect.objectContaining({ kind: "edit", text: "new", edit: { messageId: "40" } })])
    expect(core.intents("sendMedia")).toEqual([])
    expect(attachments.items.peek()).toHaveLength(2)
    // The edit is over: the files go with the next message.
    expect(model.composer.editing.peek()).toBeNull()
    for (const id of ids()) await stage(id)
    const sending = model.composer.send()
    await core.flush()
    expect(core.intents("sendMedia")).toHaveLength(2)
    for (const { tx } of core.intents("sendMedia")) core.settle(tx, "accepted")
    expect(await sending).toBe(true)
    model.dispose()
  })

  it("words the attachment reasons", async () => {
    const { core, attachments } = setup()
    const model = createComposerModel(
      withAttachments({ clock: core.time, safeUrl: (url) => url, send: () => ({ status: "accepted" }) }, attachments),
    )
    attachments.add([file("a.jpg", "image/jpeg")])
    core.settle(core.intents("attachFile")[0]!.tx, "rejected", "invalid")
    await core.flush()
    await model.composer.send()
    expect(model.errorText.peek()).toBe("An attachment couldn’t be added. Remove it or try again; your message is still here.")
    model.dispose()
  })

  it("keeps a chat's attachments for the session across composer models", () => {
    const core = scriptedCore()
    const urls = fakeBlobUrls()
    const drafts = createAttachmentDrafts({ client: core.client, userId: me, urls, clock: core.time, prober: false })
    const first = drafts.forChat(chat)
    first.add([file("a.jpg", "image/jpeg")])
    expect(drafts.forChat(chat)).toBe(first)
    expect(drafts.forChat("8" as ChatID)).not.toBe(first)
    // Until the core has it, this page alone does.
    expect(drafts.unsaved).toBe(true)
    drafts.dispose()
    expect(urls.live.size).toBe(0)
    expect(core.mediaSubs()).toHaveLength(0)
    expect(core.intents("discardAttachment")).toHaveLength(0)
    // The account ended: nothing holds the page.
    expect(drafts.unsaved).toBe(false)
  })

  it("puts what waits in one chat after what waits in another", async () => {
    const core = scriptedCore()
    const urls = fakeBlobUrls()
    const drafts = createAttachmentDrafts({ client: core.client, userId: me, urls, clock: core.time, prober: false })
    const other = "8" as ChatID
    const names = (id: ChatID) => drafts.forChat(id).items.peek().map((item) => item.fileName)
    drafts.forChat(other).add([file("c.pdf", "application/pdf")])
    drafts.forChat(chat).add([file("a.jpg", "image/jpeg"), file("b.jpg", "image/jpeg")])
    drafts.move(chat, other)
    expect(names(other)).toEqual(["c.pdf", "a.jpg", "b.jpg"])
    expect(names(chat)).toEqual([])
    // The core has them, or is about to: it is told where they wait now.
    await core.flush()
    expect(core.intents("discardAttachment")).toEqual([])
    const told = core.intents("attachFile").map(({ intent }) => [intent.fileName, intent.chatId, intent.position])
    expect(told).toEqual([["c.pdf", other, 1], ["a.jpg", chat, 1], ["b.jpg", chat, 2], ["a.jpg", other, 2], ["b.jpg", other, 3]])
    const [, first, second, ...moved] = core.intents("attachFile").map(({ intent }) => intent.attachmentId)
    expect(moved).toEqual([first, second])
    expect(urls.live.size).toBe(2)

    drafts.move("6" as ChatID, other)
    expect(names(other)).toHaveLength(3)

    drafts.dispose()
  })

  it("leaves what is being sent where it is until the core has it", async () => {
    const core = scriptedCore()
    const drafts = createAttachmentDrafts({ client: core.client, userId: me, urls: fakeBlobUrls(), clock: core.time, prober: false })
    const other = "8" as ChatID
    const names = (id: ChatID) => drafts.forChat(id).items.peek().map((item) => item.fileName)
    const press = (id: ChatID) => drafts.forChat(id).send({ kind: "send", text: "Look", entities: [], revision: 1 })
    const send = async (id: ChatID) => {
      drafts.forChat(id).add([file("a.jpg", "image/jpeg")])
      const outcome = press(id)
      // The thread turns out to be another one while the core still reads the photo.
      drafts.move(id, other)
      const { intent, tx } = core.intents("attachFile").at(-1)!
      const { sub } = core.mediaSubs((ref) => ref.kind === "attachment" && ref.attachmentId === intent.attachmentId)[0]!
      core.media(sub, { state: "ready", blob: new Blob([]), attachment: photoInfo(), upload: { state: "staged", sentBytes: 0, totalBytes: 900 } })
      core.settle(tx, "confirmed")
      await core.flush()
      return { outcome, sent: core.intents("sendMedia").at(-1)! }
    }
    const taken = await send(chat)
    core.settle(taken.sent.tx, "accepted")
    expect(await taken.outcome).toEqual({ status: "accepted" })
    await core.flush()
    expect([names(chat), names(other), core.intents("discardAttachment")]).toEqual([[], [], []])

    const back = await send("9" as ChatID)
    expect(names(other)).toEqual([])
    core.settle(back.sent.tx, "rejected", "storageFull")
    expect(await back.outcome).toEqual({ status: "rejected", reason: "storageFull" })
    await core.flush()
    expect([names("9" as ChatID), names(other)]).toEqual([[], ["a.jpg"]])
    drafts.dispose()
  })

  it("lets one whose send was not answered go on under its own IDs, so a second send is the same message", async () => {
    const core = scriptedCore()
    const drafts = createAttachmentDrafts({ client: core.client, userId: me, urls: fakeBlobUrls(), clock: core.time, prober: false })
    const other = "8" as ChatID
    const press = (id: ChatID) => drafts.forChat(id).send({ kind: "send", text: "", entities: [], revision: 1 })
    const staged = async () => {
      const { intent, tx } = core.intents("attachFile").at(-1)!
      const { sub } = core.mediaSubs((ref) => ref.kind === "attachment" && ref.attachmentId === intent.attachmentId).at(-1)!
      core.media(sub, { state: "ready", blob: new Blob([]), attachment: photoInfo(), upload: { state: "staged", sentBytes: 0, totalBytes: 900 } })
      core.settle(tx, "confirmed")
      await core.flush()
    }
    drafts.forChat(chat).add([file("a.jpg", "image/jpeg")])
    const first = press(chat)
    await staged()
    drafts.move(chat, other)
    const sent = core.intents("sendMedia").at(-1)!
    core.settle(sent.tx, "uncertain")
    expect(await first).toEqual({ status: "rejected", reason: "uncertain" })
    await core.flush()
    expect(core.intents("discardAttachment")).toEqual([])
    const second = press(other)
    await staged()
    const again = core.intents("sendMedia").at(-1)!
    expect(again.tx).not.toBe(sent.tx)
    expect(again.intent).toMatchObject({ chatId: other, attachmentId: sent.intent.attachmentId, clientKey: sent.intent.clientKey })
    core.settle(again.tx, "accepted")
    expect(await second).toEqual({ status: "accepted" })
    drafts.dispose()
  })
})

describe("composer attachments: files the core kept", () => {
  const other = "8" as ChatID
  const A = "a".repeat(24)
  const B = "b".repeat(24)
  const open = (prober: AttachmentProber | false = false) => {
    const core = scriptedCore()
    const urls = fakeBlobUrls()
    const drafts = createAttachmentDrafts({ client: core.client, userId: me, urls, clock: core.time, prober })
    const list = (...files: [id: string, chatId: ChatID, position: number, info?: AttachmentInfo][]) => {
      const sub = [...core.open()].find(([, query]) => query.kind === "waitingFiles")![0]
      const value = { kind: "waitingFiles" as const, files: files.map(([id, chatId, position, info = photoInfo()]) => ({ id, chatId, position, info })) }
      core.endpoint.patch({ resources: [{ sub, value }] })
      core.time.frame()
    }
    const bytes = (id: string, info: AttachmentInfo = photoInfo()) => {
      const { sub } = core.mediaSubs((ref) => ref.kind === "attachment" && ref.attachmentId === id)[0]!
      core.media(sub, { state: "ready", blob: new Blob([new Uint8Array(4)]), attachment: info, upload: { state: "complete", sentBytes: 900, totalBytes: 900 } })
    }
    const shown = (id: ChatID) => drafts.forChat(id).items.peek().map((item) => item.id)
    return { core, urls, drafts, list, bytes, shown }
  }
  const press = (attachments: { send: ReturnType<typeof createComposerAttachments>["send"] }) =>
    attachments.send({ kind: "send", text: "", entities: [], revision: 1 })

  it("are back in their chat's strip after a reload, in their order, and can be sent", async () => {
    const { core, urls, drafts, list, bytes, shown } = open()
    const early = drafts.forChat(chat)
    expect(early.items.peek()).toEqual([])
    list([A, chat, 1], [B, other, 1, { ...photoInfo("b.pdf"), kind: "document", mimeType: "application/pdf" }])
    expect([shown(chat), shown(other)]).toEqual([[A], [B]])
    const [photo] = early.items.peek()
    expect(photo).toMatchObject({ fileName: "a.jpg", kind: "image", size: 900 })
    bytes(A)
    expect(photo!.thumbnailUrl.peek()).toBe(urls.created[0])
    expect(photo!.status.peek()).toEqual({ phase: "uploaded" })
    // Nothing to hold a reload for, and nothing to attach again.
    expect([drafts.unsaved, core.intents("attachFile")]).toEqual([false, []])
    early.add([file("c.jpg", "image/jpeg")])
    expect(core.intents("attachFile")[0]!.intent).toMatchObject({ chatId: chat, position: 2 })
    early.remove(early.items.peek()[1]!.id)

    const outcome = press(early)
    await core.flush()
    const [sent] = core.intents("sendMedia")
    expect(sent!.intent).toMatchObject({ chatId: chat, attachmentId: A })
    core.settle(sent!.tx, "accepted")
    expect(await outcome).toEqual({ status: "accepted" })
    expect([shown(chat), urls.live.size]).toEqual([[], 0])
    // A list from before the send brings nothing back.
    list([A, chat, 1], [B, other, 1])
    expect(shown(chat)).toEqual([])
    drafts.dispose()
  })

  it("show in every window with the chat open, and leave them all when one sends or removes them", async () => {
    const { core, drafts, list, shown } = open()
    list([A, chat, 1], [B, chat, 2])
    expect(shown(chat)).toEqual([A, B])
    list([B, chat, 2])
    expect(shown(chat)).toEqual([B])
    list()
    expect(shown(chat)).toEqual([])
    await core.flush()
    expect(core.intents("discardAttachment")).toEqual([])
    expect(core.mediaSubs()).toEqual([])
    drafts.dispose()
  })

  it("one removed here stays away while the core still lists it", async () => {
    const { core, drafts, list, shown } = open()
    list([A, chat, 1])
    drafts.forChat(chat).remove(A)
    list([A, chat, 1], [B, chat, 2])
    expect(shown(chat)).toEqual([B])
    await core.flush()
    expect(core.intents("discardAttachment").map(({ intent }) => intent.attachmentId)).toEqual([A])
    drafts.dispose()
  })

  it("one that is being sent stays for the answer, and for a second try when there was none", async () => {
    const { core, drafts, list, bytes, shown } = open()
    const strip = drafts.forChat(chat)
    list([A, chat, 1])
    bytes(A)
    const outcome = press(strip)
    await core.flush()
    list()
    expect(shown(chat)).toEqual([A])
    core.settle(core.intents("sendMedia")[0]!.tx, "uncertain")
    expect(await outcome).toEqual({ status: "rejected", reason: "uncertain" })
    list()
    expect(shown(chat)).toEqual([A])
    drafts.dispose()
  })

  it("one whose upload failed is tried again from the kept bytes, which go only after", async () => {
    const { core, drafts, list, bytes, shown } = open()
    const strip = drafts.forChat(chat)
    list([A, chat, 3])
    bytes(A)
    const { sub } = core.mediaSubs()[0]!
    core.media(sub, { state: "ready", attachment: photoInfo(), upload: { state: "failed", sentBytes: 0, totalBytes: 900 } })
    strip.retry(A)
    await core.flush()
    const [again] = core.intents("attachFile")
    expect(again!.intent).toMatchObject({ fileName: "a.jpg", mimeType: "image/jpeg", position: 3 })
    expect([again!.intent.file.size, core.intents("discardAttachment")]).toEqual([4, []])
    core.settle(again!.tx, "confirmed")
    await core.flush()
    expect(core.intents("discardAttachment").map(({ intent }) => intent.attachmentId)).toEqual([A])
    expect(shown(chat)).toEqual([again!.intent.attachmentId])
    drafts.dispose()
  })

  it("a video has its first frame again", async () => {
    const { core, urls, drafts, list, bytes } = open(async () => ({ poster: new Blob([new Uint8Array(2)], { type: "image/jpeg" }) }))
    const video: AttachmentInfo = { ...photoInfo("v.mp4"), kind: "video", mimeType: "video/mp4" }
    list([A, chat, 1, video])
    const [item] = drafts.forChat(chat).items.peek()
    bytes(A, video)
    core.time.advance(1)
    await core.flush()
    expect(item!.posterUrl.peek()).toBe(urls.created[0])
    drafts.dispose()
    expect(urls.live.size).toBe(0)
  })

  it("one the core took although its answer was lost is no failure", async () => {
    const { core, drafts, list } = open()
    drafts.forChat(chat).add([file("a.jpg", "image/jpeg")])
    const { intent, tx } = core.intents("attachFile")[0]!
    core.settle(tx, "uncertain")
    await core.flush()
    const [item] = drafts.forChat(chat).items.peek()
    expect([item!.status.peek().phase, drafts.unsaved]).toEqual(["failed", true])
    list([intent.attachmentId, chat, 1])
    expect([item!.status.peek().phase, drafts.unsaved]).toEqual(["staging", false])
    drafts.dispose()
  })
})

describe("composer attachments: size, length and preview before attachFile", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])

  const probed = (prober: AttachmentProber, extra: { probeTimeoutMs?: number } = {}) => {
    const core = scriptedCore()
    let nextId = 0
    const attachments = createComposerAttachments({
      client: core.client,
      chatId: chat,
      userId: me,
      urls: fakeBlobUrls(),
      clock: core.time,
      newAttachmentId: () => (++nextId).toString(16).padStart(24, "0"),
      prober,
      ...(extra.probeTimeoutMs !== undefined ? { probeTimeoutMs: extra.probeTimeoutMs } : {}),
    })
    const tick = async (ms = 0) => {
      core.time.advance(ms)
      await core.flush()
    }
    return { core, attachments, tick }
  }

  it("hands photos and documents over at once, undecoded: the core reads a photo's size and preview itself", async () => {
    const asked: string[] = []
    const { core, attachments, tick } = probed((probedFile) => {
      asked.push((probedFile as File).name)
      return Promise.resolve({})
    })
    attachments.add([file("a.jpg", "image/jpeg"), file("notes.pdf", "application/pdf")])
    expect(core.intents("attachFile").map(({ intent }) => intent.fileName)).toEqual(["a.jpg", "notes.pdf"])
    await tick()
    expect(asked).toEqual([])
  })

  it("shows a video at once, probes it a task later, then posts its size, length and preview", async () => {
    const { core, attachments, tick } = probed(() => Promise.resolve({ width: 1280, height: 720, duration: 12, preview: jpeg }))
    attachments.add([file("clip.mp4", "video/mp4")])
    expect(attachments.items.peek()).toHaveLength(1)
    expect(core.intents("attachFile")).toEqual([])
    await tick()
    expect(core.intents("attachFile")[0]?.intent).toMatchObject({ width: 1280, height: 720, duration: 12, preview: jpeg })
  })

  it("hands the file over without hints when the probe fails or takes too long", async () => {
    const failing = probed(() => Promise.reject(new Error("cannot decode")))
    failing.attachments.add([file("a.mov", "video/quicktime")])
    await failing.tick()
    expect(failing.core.intents("attachFile")[0]?.intent).not.toHaveProperty("width")

    const stuck = probed(() => new Promise(() => undefined), { probeTimeoutMs: 1_000 })
    stuck.attachments.add([file("b.mp4", "video/mp4")])
    await stuck.tick()
    expect(stuck.core.intents("attachFile")).toEqual([])
    await stuck.tick(1_000)
    expect(stuck.core.intents("attachFile")).toHaveLength(1)
    expect(stuck.core.intents("attachFile")[0]?.intent).not.toHaveProperty("duration")
  })

  it("drops a preview over the contract's limit", async () => {
    const { core, attachments, tick } = probed(() =>
      Promise.resolve({ width: 800, height: 600, preview: new Uint8Array(ATTACHMENT_PREVIEW_MAX_BYTES + 1) }),
    )
    attachments.add([file("a.mp4", "video/mp4")])
    await tick()
    expect(core.intents("attachFile")[0]?.intent).toMatchObject({ width: 800 })
    expect(core.intents("attachFile")[0]?.intent).not.toHaveProperty("preview")
  })

  it("removed before its probe ends: nothing reaches the core, not even a discard", async () => {
    const { core, attachments, tick } = probed(() => Promise.resolve({ width: 800, height: 600 }))
    attachments.add([file("a.mp4", "video/mp4")])
    attachments.remove(attachments.items.peek()[0]!.id)
    await tick()
    expect(core.intents("attachFile")).toEqual([])
    expect(core.intents("discardAttachment")).toEqual([])
  })

  it("decodes one video at a time across every chat of the session", async () => {
    const core = scriptedCore()
    let running = 0
    let most = 0
    const finishers: (() => void)[] = []
    const prober: AttachmentProber = () =>
      new Promise((resolve) => {
        running += 1
        most = Math.max(most, running)
        finishers.push(() => {
          running -= 1
          resolve({ width: 10, height: 10 })
        })
      })
    const drafts = createAttachmentDrafts({ client: core.client, userId: me, urls: fakeBlobUrls(), clock: core.time, prober: serialProber(prober) })
    drafts.forChat(chat).add([file("a.mp4", "video/mp4"), file("b.mp4", "video/mp4")])
    drafts.forChat("8" as ChatID).add([file("c.mp4", "video/mp4")])
    core.time.advance(0)
    await core.flush()
    for (let i = 0; i < 3; i++) {
      expect(running).toBe(1)
      finishers.shift()!()
      await core.flush()
    }
    expect(most).toBe(1)
    expect(core.intents("attachFile")).toHaveLength(3)
    drafts.dispose()
  })
})

describe("composer attachments: upload activity", () => {
  it("reports the strongest kind of a sent attachment while its upload runs, and nothing for the strip alone", async () => {
    const { core, attachments, stage, request } = setup()
    attachments.add([file("a.jpg", "image/jpeg"), file("clip.mp4", "video/mp4")])
    const [photoId, videoId] = attachments.items.peek().map((item) => item.id)
    await stage(photoId!, photoInfo(), { sent: 10, total: 900 })
    await stage(videoId!, { kind: "video", fileName: "clip.mp4", mimeType: "video/mp4", size: 5_000, width: 1280, height: 720, duration: 3 }, { sent: 0, total: 5_000 })
    // In the strip and uploading: not reported (the user has not sent it).
    expect(attachments.activity!.peek()).toBeNull()
    const reported: string[] = []
    const stop = followUploadActivity(attachments.activity!, {
      beginActivity: (kind) => {
        reported.push(`begin ${kind}`)
        return () => reported.push(`end ${kind}`)
      },
    })
    const sending = attachments.send(request("look"))
    await core.flush()
    for (const { tx } of core.intents("sendMedia")) core.settle(tx, "accepted")
    expect(await sending).toEqual({ status: "accepted" })
    expect(attachments.items.peek()).toEqual([])
    expect(attachments.activity!.peek()).toBe("uploadingVideo")
    // The video finishes: the photo is still going.
    core.media(core.mediaSubs((ref) => ref.kind === "attachment" && ref.attachmentId === videoId)[0]!.sub, {
      state: "ready",
      blob: new Blob([new Uint8Array(4)]),
      upload: { state: "complete", sentBytes: 5_000, totalBytes: 5_000 },
    })
    expect(attachments.activity!.peek()).toBe("uploadingPhoto")
    core.media(core.mediaSubs((ref) => ref.kind === "attachment" && ref.attachmentId === photoId)[0]!.sub, {
      state: "ready",
      blob: new Blob([new Uint8Array(4)]),
      upload: { state: "failed", sentBytes: 10, totalBytes: 900 },
    })
    expect(attachments.activity!.peek()).toBeNull()
    expect(reported).toEqual(["begin uploadingVideo", "end uploadingVideo", "begin uploadingPhoto", "end uploadingPhoto"])
    // Every subscription is released once the uploads ended.
    expect(core.mediaSubs()).toEqual([])
    stop()
  })

  it("ends a running activity when the pane stops following it, and releases on dispose", async () => {
    const { core, attachments, stage, request } = setup()
    attachments.add([file("notes.pdf", "application/pdf")])
    const [id] = attachments.items.peek().map((item) => item.id)
    await stage(id!, { kind: "document", fileName: "notes.pdf", mimeType: "application/pdf", size: 900 }, { sent: 1, total: 900 })
    const sending = attachments.send(request(""))
    await core.flush()
    core.settle(core.intents("sendMedia")[0]!.tx, "accepted")
    await sending
    const reported: string[] = []
    const stop = followUploadActivity(attachments.activity!, {
      beginActivity: (kind) => {
        reported.push(`begin ${kind}`)
        return () => reported.push(`end ${kind}`)
      },
    })
    stop()
    expect(reported).toEqual(["begin uploadingDocument", "end uploadingDocument"])
    attachments.dispose()
    expect(core.mediaSubs()).toEqual([])
  })
})

it("Return again in a chat opened again while its photo without words is on its way is the same message", async () => {
  const { core, attachments, stage, ids } = setup()
  attachments.add([file("a.jpg", "image/jpeg")])
  await stage(ids()[0]!)
  const texts: string[] = []
  const send = attachments.wrapSend((request) => {
    texts.push(request.text)
    return { status: "rejected", reason: "invalid" }
  })
  const chatText = createChatText()
  const open = () => createComposerController({ safeUrl: () => null, hasAttachments: attachments.hasAttachments, chatText, send })
  const first = open()
  first.followStored(null)
  void first.send()
  first.dispose()
  const again = open()
  again.followStored(null)
  const answered = again.send()
  await core.flush()
  for (const { tx } of core.intents("sendMedia")) core.settle(tx, "accepted")
  await answered
  expect(core.intents("sendMedia")).toHaveLength(1)
  expect(texts).toEqual([])
  expect(again.error.peek()).toBeNull()
})
