import { Method, UploadKind, type ClientMessage } from "@inline-chat/protocol/core"
import { newClientKey, rowKey, sentMessageRowId, type AttachmentId, type MessageRow, type WaitingFilesResource } from "@inline/core-protocol"
import { mediaSendIntents, optimisticMediaRow } from "@inline/core-protocol/media-sends"
import { chatId as makeChatId, type ChatID } from "@inline/ids"
import { afterEach, describe, expect, it, vi } from "vitest"
import { UNSENT_ATTACHMENT_TTL_MS } from "../attachments"
import { PART_SIZE, type MediaCore } from "../../media"
import { createImagePreparer } from "../../media/image/prepare-image"
import { ascii, exif, jpeg } from "../../media/testing/pictures"
import { testBytes } from "../../media/testing/transfer-server"
import { blobBytes, mediaOf, MediaModelHost } from "./media-host"
import { self } from "./model-host"

/**
 * Attachments and media sends through the real host: staged durably, sent
 * once after the upload with the server's media ID, across restarts; cancel
 * and retry.
 */

const chat = makeChatId(10)

const running: MediaModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

let attachmentSeq = 0
const attachmentId = (): AttachmentId => (++attachmentSeq).toString(16).padStart(24, "0")

const boot = async (options?: ConstructorParameters<typeof MediaModelHost>[0]) => {
  const mh = new MediaModelHost(options)
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  mh.model.postMessage({ chatId: 10n, fromId: 2n, text: "hello" })
  await mh.seedDisk()
  await mh.start()
  mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
  await mh.until(() => mh.ui.list(2).length === 1, "window")
  return mh
}

const attach = async (
  mh: MediaModelHost,
  id: AttachmentId,
  bytes: number,
  kind: "photo" | "document" = "photo",
  waiting: { chatId?: ChatID; position?: number } = {},
) => {
  mh.intent(`attach-${id}`, {
    kind: "attachFile",
    attachmentId: id,
    file: new Blob([testBytes(bytes, bytes) as Uint8Array<ArrayBuffer>], { type: kind === "photo" ? "image/jpeg" : "application/pdf" }),
    fileName: kind === "photo" ? "photo.jpg" : "notes.pdf",
    mimeType: kind === "photo" ? "image/jpeg" : "application/pdf",
    ...(kind === "photo" ? { width: 800, height: 600 } : {}),
    ...waiting,
  })
  expect((await mh.final(`attach-${id}`)).status).toBe("confirmed")
}

const rows = (mh: MediaModelHost) => mh.ui.rows(2) as MessageRow[]
const row = (mh: MediaModelHost, clientKey: string) =>
  mh.ui.state.rows.get(rowKey("message", sentMessageRowId(chat, clientKey))) as MessageRow | undefined
const sends = (mh: MediaModelHost) =>
  mh.transport.sent.filter(
    (message: ClientMessage) =>
      message.body.oneofKind === "rpcCall" && message.body.rpcCall.input.oneofKind === "sendMessage",
  )
const sendInputs = (mh: MediaModelHost) =>
  sends(mh).map((message) => {
    const input = message.body.oneofKind === "rpcCall" ? message.body.rpcCall.input : undefined
    return input?.oneofKind === "sendMessage" ? input.sendMessage : undefined
  })
const uploadsLeft = async (mh: MediaModelHost) => (await mh.bytes.list(`accounts/u${self}/media/uploads/`)).length
const jobsLeft = async (mh: MediaModelHost) => (await mh.bytes.list(`accounts/u${self}/media/jobs/`)).length

it("says that closing the only tab stops an upload, while a sent file is on its way", async () => {
  const mh = await boot()
  mh.transfers.fault({ method: Method.SAVE_UPLOAD_PART, kind: "hold-before", times: 10 })
  const stops = () => mh.ui.core(1)?.closingStopsUploads
  const id = attachmentId()
  await attach(mh, id, PART_SIZE * 2)
  await mh.until(() => mh.transfers.held().length > 0, "the upload on its way")
  // It only waits in the composer, where it is still after a reload.
  expect(stops()).toBeUndefined()
  const key = newClientKey()
  mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey: key }] })[0]!)
  await mh.until(() => stops() === true, "said")
  // Another tab would carry on with it.
  const other = mh.host.openContext()
  await mh.until(() => stops() === undefined, "not with another tab")
  other.close()
  await mh.until(() => stops() === true, "alone again")
  // Without a network it does not go out either way.
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: false } })
  await mh.until(() => stops() === undefined, "offline")
  mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
  await mh.until(() => {
    for (const held of mh.transfers.held()) held.release()
    return row(mh, key)?.state === "sent"
  }, "sent")
  await mh.until(() => stops() === undefined, "done")
})

describe("attachFile", () => {
  it("stages the file and shows its bytes, info and upload progress", async () => {
    const mh = await boot()
    mh.transfers.fault({ method: Method.SAVE_UPLOAD_PART, kind: "hold-before", times: 10 })
    const id = attachmentId()
    await attach(mh, id, PART_SIZE * 2)
    mh.ui.subscribeTo(5, { kind: "media", media: { kind: "attachment", attachmentId: id } })
    await mh.until(() => mediaOf(mh.ui, 5)?.state === "ready", "attachment ready")
    const resource = mediaOf(mh.ui, 5)!
    expect(resource.attachment).toMatchObject({ kind: "photo", width: 800, height: 600, size: PART_SIZE * 2 })
    expect(resource.upload).toMatchObject({ totalBytes: PART_SIZE * 2 })
    expect((await blobBytes(resource.blob))!.length).toBe(PART_SIZE * 2)
    await mh.until(() => {
      for (const held of mh.transfers.held()) held.release()
      return mediaOf(mh.ui, 5)?.upload?.state === "complete"
    }, "uploaded")
  })
})

/** Files staged through a host with an image preparer: what the server is asked to store for each. */
describe("what a file is uploaded as", () => {
  const stage = async (
    files: readonly { name: string; type: string; width?: number; height?: number; bytes?: readonly number[] }[],
    image: { width: number; height: number } | null = { width: 1200, height: 900 },
  ) => {
    const mh = new MediaModelHost({
      imagePreparer: createImagePreparer({
        decode: async (file) => (image && file.type !== "image/svg+xml" ? { ...image, close: () => {} } : undefined),
        draw: () => ({ isTransparent: () => false, encode: async (type) => new Blob([new Uint8Array(500)], { type }) }),
      }),
    })
    running.push(mh)
    mh.model.addUser(2n, "Ada")
    await mh.seedDisk()
    await mh.start()
    const results = []
    for (const [index, { name, type, bytes, ...size }] of files.entries()) {
      mh.intent(`f${index}`, {
        kind: "attachFile",
        attachmentId: attachmentId(),
        file: new Blob([(bytes ? Uint8Array.from(bytes) : testBytes(5_000, index)) as Uint8Array<ArrayBuffer>], { type }),
        fileName: name,
        mimeType: type,
        ...size,
      })
      results.push((await mh.final(`f${index}`)).status)
    }
    const accepted = results.filter((status) => status === "confirmed").length
    await mh.until(() => mh.transfers.finalized.length >= accepted, "uploaded")
    const uploads = Array.from(mh.transfers.uploads.values(), ({ input }) => [UploadKind[input.kind], input.mimeType, input.fileName])
    const sent = Array.from(mh.transfers.uploads.values(), ({ parts }) => Array.from(parts.get(0)!))
    return { results, uploads, sent }
  }

  it("a photo is named after the type it became, so the server takes it", async () => {
    const { uploads } = await stage([
      { name: "IMG_0001.HEIC", type: "image/heic" },
      { name: "photo.jfif", type: "image/jpeg" },
      { name: "shot", type: "image/webp" },
      { name: "Trip.JPEG", type: "image/jpeg" },
      { name: "v1.2.png", type: "image/png" },
      { name: "from the web.avif", type: "image/avif" },
    ])
    expect(uploads).toEqual([
      ["PHOTO", "image/jpeg", "IMG_0001.jpg"],
      ["PHOTO", "image/jpeg", "photo.jpg"],
      ["PHOTO", "image/jpeg", "shot.jpg"],
      ["PHOTO", "image/jpeg", "Trip.JPEG"],
      ["PHOTO", "image/jpeg", "v1.2.jpg"],
      ["PHOTO", "image/jpeg", "from the web.jpg"],
    ])
  })

  it("an image that is no photo goes as a file, under its own name", async () => {
    const files = [
      { name: "logo.svg", type: "image/svg+xml" },
      { name: "party.gif", type: "image/gif", bytes: ascii("GIF89a") },
    ]
    expect((await stage(files)).uploads).toEqual([
      ["DOCUMENT", "image/svg+xml", "logo.svg"],
      ["DOCUMENT", "image/gif", "party.gif"],
    ])
    expect((await stage([{ name: "line.png", type: "image/png" }], { width: 4200, height: 200 })).uploads).toEqual([["DOCUMENT", "image/png", "line.png"]])
  })

  it("only an MP4 of a known size goes as a video; every other one goes as a file", async () => {
    const size = { width: 1920, height: 1080 }
    const { uploads } = await stage([
      { name: "clip.MP4", type: "video/mp4", ...size },
      { name: "clip.m4v", type: "video/mp4", ...size },
      { name: "Screen Recording.mov", type: "video/quicktime", ...size },
      { name: "clip.webm", type: "video/webm", ...size },
      { name: "unreadable.mp4", type: "video/mp4" },
    ])
    expect(uploads).toEqual([
      ["VIDEO", "video/mp4", "clip.MP4"],
      ["VIDEO", "video/mp4", "clip.mp4"],
      ["DOCUMENT", "video/quicktime", "Screen Recording.mov"],
      ["DOCUMENT", "video/webm", "clip.webm"],
      ["DOCUMENT", "video/mp4", "unreadable.mp4"],
    ])
  })

  it("no picture and no video goes with its place and camera, also one this browser cannot draw", async () => {
    const place = [0, 0, 0, 16, ...ascii("udta"), ...ascii("48.9,02.")]
    const video = [0, 0, 0, 8, ...ascii("ftyp"), 0, 0, 0, 24, ...ascii("moov"), ...place]
    const files = [
      { name: "a.jpg", type: "image/jpeg", bytes: jpeg(exif({ make: "Apple" })) },
      { name: "clip.mov", type: "video/quicktime", bytes: video },
      { name: "clip.mp4", type: "video/mp4", width: 640, height: 360, bytes: video },
    ]
    const { uploads, sent } = await stage(files, null)
    expect(uploads.map(([kind]) => kind)).toEqual(["DOCUMENT", "DOCUMENT", "VIDEO"])
    const blanked = [...video.slice(0, 20), ...ascii("free"), ...Array<number>(8).fill(0)]
    expect(sent).toEqual([jpeg(), blanked, blanked])
  })

  it("a picture or video the browser has no type for goes by its name", async () => {
    const video = [0, 0, 0, 8, ...ascii("ftyp"), 0, 0, 0, 24, ...ascii("moov"), 0, 0, 0, 16, ...ascii("udta"), ...ascii("48.9,02.")]
    const { uploads, sent } = await stage(
      [
        { name: "IMG_1.HEIC", type: "", bytes: video },
        { name: "clip.mov", type: "application/octet-stream", bytes: video },
        { name: "notes.mov.zip", type: "", bytes: video },
        { name: "mov", type: "", bytes: video },
      ],
      null,
    )
    expect(uploads).toEqual([
      ["DOCUMENT", "image/heic", "IMG_1.HEIC"],
      ["DOCUMENT", "video/quicktime", "clip.mov"],
      ["DOCUMENT", "application/octet-stream", "notes.mov.zip"],
      ["DOCUMENT", "application/octet-stream", "mov"],
    ])
    expect(sent.map((bytes) => String.fromCharCode(...bytes).includes("48.9"))).toEqual([false, false, true, true])
  })
})

describe("sendMedia", () => {
  it("the sending row keeps showing the file until the sent one takes it over, without a download", async () => {
    const mh = await boot()
    const id = attachmentId()
    mh.ui.subscribeTo(5, { kind: "media", media: { kind: "attachment", attachmentId: id } })
    await attach(mh, id, PART_SIZE * 3 + 10)
    await mh.until(() => mediaOf(mh.ui, 5)?.state === "ready", "local bytes")
    const clientKey = newClientKey()
    mh.transport.hold()
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    await mh.until(() => mediaOf(mh.ui, 5)?.upload?.state === "complete" && sends(mh).length === 1, "uploaded and asked")
    // Uploaded, the send not answered: the row still says sending, and its bytes are still there.
    expect(row(mh, clientKey)?.state).toBe("sending")
    expect(mediaOf(mh.ui, 5)?.state).toBe("ready")
    // One read of the file for the whole upload.
    const blobs = mh.ui.patches.flatMap((patch) => patch.resources.flatMap(({ value }) => (value.kind === "media" && value.blob ? [value.blob] : [])))
    expect(new Set(blobs).size).toBe(1)
    await mh.settleUntil(mh.transport.release())
    expect((await mh.final("send")).status).toBe("confirmed")
    await mh.synced()
    expect(row(mh, clientKey)?.state).toBe("sent")
    // The bytes are cached as the server's file (the model's message names none), and the staged copy is gone.
    const { cache } = (mh.host as unknown as { account: { media: { core: MediaCore } } }).account.media.core
    const [fileUniqueId] = mh.transfers.finalized
    expect((await blobBytes(await cache.read({ fileUniqueId: fileUniqueId!, variant: "f" })))!.length).toBe(PART_SIZE * 3 + 10)
    expect(await uploadsLeft(mh)).toBe(0)
  })

  it("a photo's row says from its first frame whether the photo is see-through", async () => {
    const see = async (alpha: number) => {
      const mh = await boot({
        imagePreparer: createImagePreparer({
          decode: async () => ({ width: 800, height: 600, close: () => {} }),
          draw: () => ({ isTransparent: (below = 255) => alpha < below, encode: async (type) => new Blob([new Uint8Array(500)], { type }) }),
        }),
      })
      const id = attachmentId()
      mh.intent("attach", { kind: "attachFile", attachmentId: id, file: new Blob([testBytes(5_000, 1) as Uint8Array<ArrayBuffer>]), fileName: "a.png", mimeType: "image/png" })
      await mh.final("attach")
      const clientKey = newClientKey()
      mh.transport.hold()
      mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
      await mh.until(() => row(mh, clientKey) != null, "optimistic row")
      const { media } = row(mh, clientKey)!
      return media?.kind === "photo" && [media.photo.format, media.photo.transparent]
    }
    expect(await see(0)).toEqual(["png", true])
    // A soft edge: sent as a PNG, and shown in a bubble.
    expect(await see(200)).toEqual(["png", false])
  })

  it("one attachment: optimistic row with its final size, uploaded, sent once with the media ID", async () => {
    const mh = await boot()
    const id = attachmentId()
    await attach(mh, id, PART_SIZE + 10)
    const clientKey = newClientKey()
    const [intent] = mediaSendIntents({ chatId: chat, text: "look", attachments: [{ attachmentId: id, clientKey }] })
    mh.transport.hold()
    mh.intent("send", intent!)
    await mh.until(() => mh.ui.result("send")?.status === "accepted", "accepted")
    await mh.until(() => row(mh, clientKey) != null, "optimistic row")
    const optimistic = row(mh, clientKey)!
    const info = mediaOf(mh.ui, 99)?.attachment
    expect(info).toBeUndefined()
    expect(optimistic).toMatchObject({
      state: "sending",
      text: "look",
      upload: { attachmentId: id, attachment: { kind: "photo", width: 800, height: 600 } },
      media: { kind: "photo", photo: { sizes: [{ width: 800, height: 600 }] } },
    })
    // The UI builds the same row from the attachment's info (and its transaction ID).
    expect(optimisticMediaRow(intent!, optimistic.upload!.attachment, self, optimistic.date, "send")).toEqual(optimistic)
    await mh.settleUntil(mh.transport.release())
    expect((await mh.final("send")).status).toBe("confirmed")
    await mh.synced()
    const sent = row(mh, clientKey)!
    expect(sent.state).toBe("sent")
    expect(sent.messageId).toBeDefined()
    expect(sent.upload).toBeUndefined()
    expect(sendInputs(mh)).toHaveLength(1)
    expect(sendInputs(mh)[0]!.media?.media.oneofKind).toBe("photo")
    expect(mh.model.messagesWithRandomId(BigInt(clientKey))).toHaveLength(1)
    expect(mh.transfers.finalized).toHaveLength(1)
    expect(await uploadsLeft(mh)).toBe(0)
    expect(await jobsLeft(mh)).toBe(0)
    expect(await mh.disk.count("pending_transaction")).toBe(0)
  })

  it("three attachments: three messages in order, the caption on the first", async () => {
    const mh = await boot()
    const items = [
      { attachmentId: attachmentId(), clientKey: newClientKey() },
      { attachmentId: attachmentId(), clientKey: newClientKey() },
      { attachmentId: attachmentId(), clientKey: newClientKey() },
    ]
    // The first upload is the slowest: order still holds.
    mh.transfers.latency = (method, input) =>
      method === Method.SAVE_UPLOAD_PART && input.oneofKind === "saveUploadPart" && input.saveUploadPart.partIndex === 2
        ? 5_000
        : 0
    await attach(mh, items[0]!.attachmentId, PART_SIZE * 3, "document")
    await attach(mh, items[1]!.attachmentId, 1000)
    await attach(mh, items[2]!.attachmentId, 2000)
    const intents = mediaSendIntents({ chatId: chat, text: "three", attachments: items })
    intents.forEach((intent, index) => mh.intent(`s${index}`, intent))
    for (let index = 0; index < 3; index++) expect((await mh.final(`s${index}`)).status).toBe("confirmed")
    const inputs = sendInputs(mh)
    expect(inputs.map((input) => input!.randomId?.toString())).toEqual(items.map((item) => item.clientKey))
    expect(inputs.map((input) => input!.message ?? "")).toEqual(["three", "", ""])
    expect(inputs.map((input) => input!.media?.media.oneofKind)).toEqual(["document", "photo", "photo"])
    expect(rows(mh).map((message) => message.clientKey).filter(Boolean)).toEqual(items.map((item) => item.clientKey))
    expect(mh.transfers.finalized).toHaveLength(3)
  })

  it("a restart between the upload and the send's acknowledgement sends exactly once", async () => {
    const mh = await boot()
    const id = attachmentId()
    await attach(mh, id, 4096)
    const clientKey = newClientKey()
    // The server applies the send but its answer is lost with the process.
    let armed = true
    mh.endpoint.interceptor = (frame) => {
      if (
        armed &&
        frame.kind === "result" &&
        frame.message.body.oneofKind === "rpcResult" &&
        frame.message.body.rpcResult.result.oneofKind === "sendMessage"
      ) {
        armed = false
        return "drop"
      }
      return "deliver"
    }
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    await mh.until(() => sends(mh).length === 1 && !armed, "sent, answer lost")
    await mh.stop()
    expect(await mh.disk.count("pending_transaction")).toBe(1)
    await mh.start()
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
    await mh.until(() => mh.model.messagesWithRandomId(BigInt(clientKey)).length === 1 && sends(mh).length >= 1, "resent")
    await mh.until(() => row(mh, clientKey)?.state === "sent", "sent row")
    await mh.synced()
    expect(mh.model.messagesWithRandomId(BigInt(clientKey))).toHaveLength(1)
    expect(mh.transfers.finalized).toHaveLength(1)
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    expect(await jobsLeft(mh)).toBe(0)
  })

  it("a restart before the upload finished resumes it and sends once", async () => {
    const mh = await boot()
    mh.transfers.fault({ method: Method.FINISH_UPLOAD, kind: "hold-before" })
    const id = attachmentId()
    await attach(mh, id, PART_SIZE * 2)
    const clientKey = newClientKey()
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    await mh.until(() => mh.transfers.held().length === 1, "finish held")
    await mh.stop()
    await mh.start()
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
    await mh.until(() => row(mh, clientKey)?.state === "sent", "sent after restart")
    expect(mh.model.messagesWithRandomId(BigInt(clientKey))).toHaveLength(1)
    expect(mh.transfers.finalized).toHaveLength(1)
  })

  it.each([true, false])("an attachment waiting in a composer can still be sent when another tab's core takes over (uploaded: %s)", async (uploaded) => {
    const mh = await boot()
    if (!uploaded) mh.transfers.fault({ method: Method.SAVE_UPLOAD_PART, kind: "hold-before", times: 1 })
    const id = attachmentId()
    await attach(mh, id, PART_SIZE * 2)
    if (uploaded) await mh.until(() => mh.transfers.finalized.length === 1, "uploaded")
    await mh.stop()
    await mh.start()
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
    const clientKey = newClientKey()
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    expect((await mh.final("send")).status).toBe("confirmed")
    expect(mh.transfers.finalized).toHaveLength(1)
    await mh.synced()
    expect(await jobsLeft(mh)).toBe(0)
  })

  it("an attachment nobody sent goes after a day", async () => {
    const mh = await boot()
    await attach(mh, attachmentId(), PART_SIZE)
    await mh.until(() => mh.transfers.finalized.length === 1, "uploaded")
    await mh.stop()
    vi.setSystemTime(Date.now() + UNSENT_ATTACHMENT_TTL_MS + 1)
    await mh.start()
    await mh.synced()
    expect(await jobsLeft(mh)).toBe(0)
    expect(await uploadsLeft(mh)).toBe(0)
  })

  describe("files that wait in a chat's composer", () => {
    const waiting = (mh: MediaModelHost) => {
      const resource = mh.ui.state.resources.get(6)
      return resource?.kind === "waitingFiles" ? (resource as WaitingFilesResource).files.map(({ id, chatId }) => [id, chatId]) : undefined
    }
    const until = (mh: MediaModelHost, ids: readonly AttachmentId[], where = chat) =>
      mh.until(() => JSON.stringify(waiting(mh)) === JSON.stringify(ids.map((id) => [id, where])), "waiting files")

    it("are listed in their order, with what they are, also days later after a restart", async () => {
      const mh = await boot()
      mh.ui.subscribeTo(6, { kind: "waitingFiles" })
      await until(mh, [])
      const [first, second, unplaced] = [attachmentId(), attachmentId(), attachmentId()]
      await attach(mh, second, PART_SIZE, "document", { chatId: chat, position: 2 })
      await attach(mh, first, 2_000, "photo", { chatId: chat, position: 1 })
      await attach(mh, unplaced, 3_000)
      await until(mh, [first, second])
      await mh.until(() => mh.transfers.finalized.length === 3, "uploaded")
      await mh.stop()
      vi.setSystemTime(Date.now() + 5 * UNSENT_ATTACHMENT_TTL_MS)
      await mh.start()
      mh.ui.subscribeTo(6, { kind: "waitingFiles" })
      await until(mh, [first, second])
      const { files } = mh.ui.state.resources.get(6) as WaitingFilesResource
      expect(files.map(({ info }) => info)).toMatchObject([
        { kind: "photo", fileName: "photo.jpg", size: 2_000 },
        { kind: "document", fileName: "notes.pdf", size: PART_SIZE },
      ])
      mh.ui.subscribeTo(5, { kind: "media", media: { kind: "attachment", attachmentId: first } })
      await mh.until(() => mediaOf(mh.ui, 5)?.state === "ready", "bytes")
      expect((await blobBytes(mediaOf(mh.ui, 5)!.blob))!.length).toBe(2_000)
    })

    it("one that never got through starts over days later, and can be sent", async () => {
      const mh = await boot()
      const id = attachmentId()
      mh.transfers.fault({ method: Method.SAVE_UPLOAD_PART, kind: "hold-before", times: 1 })
      await attach(mh, id, PART_SIZE, "photo", { chatId: chat, position: 1 })
      await mh.stop()
      for (const held of mh.transfers.held()) held.release()
      vi.setSystemTime(Date.now() + 5 * UNSENT_ATTACHMENT_TTL_MS)
      await mh.start()
      await mh.until(() => mh.transfers.finalized.length === 1, "uploaded")
      mh.intent("s", { kind: "sendMedia", chatId: chat, attachmentId: id, clientKey: newClientKey() })
      expect((await mh.final("s")).status).toBe("confirmed")
    })

    it("one that is sent or taken away is not listed again", async () => {
      const mh = await boot()
      mh.ui.subscribeTo(6, { kind: "waitingFiles" })
      const [sent, removed] = [attachmentId(), attachmentId()]
      await attach(mh, sent, PART_SIZE, "photo", { chatId: chat, position: 1 })
      await attach(mh, removed, PART_SIZE, "photo", { chatId: chat, position: 2 })
      await until(mh, [sent, removed])
      mh.transfers.fault({ method: Method.CREATE_UPLOAD, kind: "hold-before", times: 10 })
      mh.intent("s", { kind: "sendMedia", chatId: chat, attachmentId: sent, clientKey: newClientKey() })
      await until(mh, [removed])
      // A second window that still showed it: it goes out once.
      mh.intent("again", { kind: "sendMedia", chatId: chat, attachmentId: sent, clientKey: newClientKey() })
      expect(await mh.final("again")).toMatchObject({ status: "rejected" })
      mh.intent("d", { kind: "discardAttachment", attachmentId: removed })
      await until(mh, [])
      await mh.stop()
      await mh.start()
      mh.ui.subscribeTo(6, { kind: "waitingFiles" })
      await until(mh, [])
    })

    it("two windows that send the same one at the same moment send it once", async () => {
      const mh = await boot()
      const id = attachmentId()
      await attach(mh, id, PART_SIZE, "photo", { chatId: chat, position: 1 })
      mh.intent("a", { kind: "sendMedia", chatId: chat, attachmentId: id, clientKey: newClientKey() })
      mh.intent("b", { kind: "sendMedia", chatId: chat, attachmentId: id, clientKey: newClientKey() })
      expect([(await mh.final("a")).status, (await mh.final("b")).status]).toEqual(["confirmed", "rejected"])
      expect(sends(mh)).toHaveLength(1)
    })

    it("one handed over again waits where it was put last", async () => {
      const mh = await boot()
      mh.ui.subscribeTo(6, { kind: "waitingFiles" })
      const id = attachmentId()
      const other = makeChatId(11)
      await attach(mh, id, PART_SIZE, "photo", { chatId: chat, position: 1 })
      mh.intent("move", { kind: "attachFile", attachmentId: id, file: new Blob([]), fileName: "photo.jpg", mimeType: "image/jpeg", chatId: other, position: 4 })
      expect((await mh.final("move")).status).toBe("confirmed")
      await until(mh, [id], other)
      expect(mh.transfers.uploads.size).toBe(1)
      await mh.stop()
      await mh.start()
      mh.ui.subscribeTo(6, { kind: "waitingFiles" })
      await until(mh, [id], other)
    })
  })

  it("cancelling the message cancels its upload and nothing is sent", async () => {
    const mh = await boot()
    mh.transfers.fault({ method: Method.SAVE_UPLOAD_PART, kind: "hold-before", times: 10 })
    const id = attachmentId()
    await attach(mh, id, PART_SIZE * 3)
    const clientKey = newClientKey()
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    await mh.until(() => row(mh, clientKey) != null && mh.transfers.held().length > 0, "uploading")
    mh.intent("del", { kind: "deleteMessages", chatId: chat, messageIds: [], clientKeys: [clientKey] })
    expect((await mh.final("del")).status).toBe("confirmed")
    await mh.until(() => row(mh, clientKey) == null, "row gone")
    for (const held of mh.transfers.held()) held.drop()
    await mh.synced()
    expect(sends(mh)).toHaveLength(0)
    expect(mh.transfers.callsOf(Method.CANCEL_UPLOAD).length).toBeGreaterThan(0)
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    expect(await uploadsLeft(mh)).toBe(0)
    expect(rows(mh).map((message) => message.text)).toEqual(["hello"])
  })

  it("a failed upload leaves the message failed; retrySend uploads again and sends once", async () => {
    const mh = await boot()
    mh.transfers.finalizationFailure = { code: 3, retryable: false }
    const id = attachmentId()
    await attach(mh, id, 4096)
    const clientKey = newClientKey()
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    expect(await mh.final("send")).toMatchObject({ status: "rejected", reason: "server" })
    await mh.until(() => row(mh, clientKey)?.state === "failed", "failed row")
    expect(row(mh, clientKey)!.upload).toBeDefined()
    expect(sends(mh)).toHaveLength(0)

    mh.transfers.finalizationFailure = undefined
    mh.intent("retry", { kind: "retrySend", chatId: chat, clientKey })
    expect((await mh.final("retry")).status).toBe("confirmed")
    await mh.until(() => row(mh, clientKey)?.state === "sent", "sent")
    expect(sends(mh)).toHaveLength(1)
    expect(mh.model.messagesWithRandomId(BigInt(clientKey))).toHaveLength(1)
  })

  it("uploads that fail after a restart say so on their messages, also with the chat closed", async () => {
    const mh = await boot()
    mh.transfers.fault({ method: Method.FINISH_UPLOAD, kind: "hold-before", times: 2 })
    // Two: a closed chat's last message is read at the start, the one before it is not.
    const attachments = [
      { attachmentId: attachmentId(), clientKey: newClientKey() },
      { attachmentId: attachmentId(), clientKey: newClientKey() },
    ]
    for (const { attachmentId: id } of attachments) await attach(mh, id, PART_SIZE * 2)
    mediaSendIntents({ chatId: chat, attachments }).forEach((intent, index) => mh.intent(`send-${index}`, intent))
    await mh.until(() => mh.transfers.held().length === 2, "both held")
    await mh.stop()
    mh.transfers.finalizationFailure = { code: 3, retryable: false }
    await mh.start()
    await mh.until(() => mh.transfers.callsOf(Method.FINISH_UPLOAD).length >= 4, "both refused")
    await mh.synced()
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
    await mh.until(() => rows(mh).length === 3, "window")
    await mh.synced()
    expect(attachments.map(({ clientKey }) => row(mh, clientKey)?.state)).toEqual(["failed", "failed"])
  })

  it("goes with its chat when the account is removed while it uploads", async () => {
    const mh = await boot()
    mh.transfers.fault({ method: Method.FINISH_UPLOAD, kind: "hold-before" })
    const id = attachmentId()
    await attach(mh, id, PART_SIZE * 2)
    const clientKey = newClientKey()
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    await mh.until(() => mh.transfers.held().length === 1, "finish held")
    mh.model.removeSelf(10n)
    await mh.until(() => rows(mh).length === 0, "chat gone")
    for (const held of mh.transfers.held()) held.release()
    await mh.final("send")
    await mh.synced()
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    expect(await uploadsLeft(mh)).toBe(0)
    expect(await jobsLeft(mh)).toBe(0)
  })

  it("goes with its chat when the account is removed after it failed", async () => {
    const mh = await boot()
    mh.transfers.finalizationFailure = { code: 3, retryable: false }
    const id = attachmentId()
    await attach(mh, id, 4096)
    const clientKey = newClientKey()
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey }] })[0]!)
    await mh.until(() => row(mh, clientKey)?.state === "failed", "failed row")
    mh.model.removeSelf(10n)
    await mh.until(() => rows(mh).length === 0, "chat gone")
    await mh.stop()
    await mh.start()
    await mh.synced()
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    expect(await uploadsLeft(mh)).toBe(0)
    expect(await jobsLeft(mh)).toBe(0)
  })

  /** An app closed with a file still uploading to a chat the account was removed from. */
  const closedAfterLosingTheChat = async () => {
    const mh = await boot()
    mh.transfers.fault({ method: Method.FINISH_UPLOAD, kind: "hold-before" })
    const id = attachmentId()
    await attach(mh, id, PART_SIZE * 2)
    mh.intent("send", mediaSendIntents({ chatId: chat, attachments: [{ attachmentId: id, clientKey: newClientKey() }] })[0]!)
    await mh.until(() => mh.transfers.held().length === 1, "finish held")
    mh.model.removeSelf(10n)
    await mh.until(() => rows(mh).length === 0, "chat gone")
    await mh.stop()
    return mh
  }

  it("removed while it uploads, and the app closed: it holds up nothing sent after the account is back", async () => {
    const mh = await closedAfterLosingTheChat()
    await mh.start()
    await mh.synced()
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    mh.model.addSelf(10n)
    await mh.synced()
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
    await mh.until(() => rows(mh).length > 0, "chat back")
    const clientKey = newClientKey()
    mh.intent("text", { kind: "sendText", chatId: chat, clientKey, text: "back" })
    expect((await mh.final("text")).status).toBe("confirmed")
    expect(mh.model.messagesWithRandomId(BigInt(clientKey))).toHaveLength(1)
  })

  it("removed while it uploads, and the disk full at the next start: the app starts and sends nothing", async () => {
    const mh = await closedAfterLosingTheChat()
    mh.disk.full = true
    await mh.start({ online: false })
    expect(mh.ui.core(1)).toMatchObject({ phase: "ready", storage: "full" })
    mh.ui.post({ kind: "signal", signal: { kind: "online", online: true } })
    await mh.time.advance(60_000)
    expect(sends(mh)).toHaveLength(0)
    // The next start with room cleans up.
    mh.disk.full = false
    await mh.stop()
    await mh.start()
    await mh.synced()
    expect(await mh.disk.count("pending_transaction")).toBe(0)
    expect(await uploadsLeft(mh)).toBe(0)
  })

  it("rejects a send that names no staged attachment, and an empty file, as data", async () => {
    const mh = await boot()
    mh.intent("s", { kind: "sendMedia", chatId: chat, clientKey: newClientKey(), attachmentId: attachmentId() })
    expect(await mh.final("s")).toMatchObject({ status: "rejected", reason: "invalid" })
    mh.intent("a", {
      kind: "attachFile",
      attachmentId: attachmentId(),
      file: new Blob([]),
      fileName: "x",
      mimeType: "text/plain",
    })
    expect(await mh.final("a")).toMatchObject({ status: "rejected", reason: "invalid" })
  })
})
