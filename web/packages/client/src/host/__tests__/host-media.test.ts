import type { MediaRef } from "@inline/core-protocol"
import { chatId as makeChatId, messageId as makeMessageId } from "@inline/ids"
import { Log } from "@inline/log"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind, messageKey } from "../../database/models"
import { MediaCore, MemoryByteStore } from "../../media"
import { testBytes, TransferServer } from "../../media/testing/transfer-server"
import { VirtualClock } from "../../testing/virtual-clock"
import { HostMedia, nameForType } from "../media"

/** `HostMedia` over the real media core and the scripted transfer server, on a virtual clock. */

const chat = makeChatId(7)
const cores: MediaCore[] = []
afterEach(async () => {
  for (const core of cores.splice(0)) await core.close()
})

const setup = async () => {
  const clock = new VirtualClock()
  const server = new TransferServer(clock)
  const log = new Log("test", { sink: false })
  const core = await MediaCore.open({
    accountKey: "u1",
    rpc: () => Promise.reject(new Error("no rpc")),
    fetch: server.fetch,
    store: new MemoryByteStore(clock),
    clock,
    log,
  })
  cores.push(core)
  const messages = new Map<string, unknown>()
  const media = new HostMedia({
    media: core,
    view: { get: (_kind: unknown, key: string) => messages.get(key) } as never,
    attachment: () => undefined,
    refreshUrl: async () => undefined,
    now: () => clock.now(),
    onChange: () => {},
    log,
  })
  const photo = (id: number, file: string): Extract<MediaRef, { kind: "message" }> => {
    if (!server.files.has(file)) server.addFile(file, testBytes(1_000, id), "image/jpeg")
    const key = messageKey(chat, makeMessageId(id))
    const size = { type: "f", w: 800, h: 600, size: 1_000, cdnUrl: server.fileUrl(file), fileUniqueId: file }
    messages.set(key, {
      kind: DbObjectKind.Message,
      id: key,
      media: { media: { oneofKind: "photo", photo: { photo: { id: 5n, date: 1n, format: 1, fileUniqueId: file, sizes: [size] } } } },
    })
    return { kind: "message", chatId: chat, messageId: makeMessageId(id), size: "f" }
  }
  return { clock, server, media, messages, photo }
}

describe("media subscriptions and the network", () => {
  it("an image that failed while the network was going away loads once it is back; one the server refused does not", async () => {
    const { clock, server, media, photo } = await setup()
    const lost = photo(1, "INPlostphoto0001")
    const gone = photo(2, "INPgonephoto0002")
    server.httpFault({ kind: "status", status: 503, times: 3 })
    media.open(1, lost)
    await clock.runUntil(() => media.resource(1)?.state === "failed")
    expect(media.resource(1)?.failure).toBe("http")
    expect(server.httpRequests).toHaveLength(3)
    server.httpFault({ kind: "status", status: 404 })
    media.open(2, gone)
    await clock.runUntil(() => media.resource(2)?.state === "failed")
    const asked = () => server.httpRequests.filter((request) => request.url.includes("INPgonephoto0002")).length
    const askedBefore = asked()
    expect(askedBefore).toBeGreaterThan(0)
    media.setOnline(false)
    media.setOnline(true)
    await clock.runUntil(() => media.resource(1)?.state === "ready")
    await clock.settle()
    expect(media.resource(2)?.state).toBe("failed")
    expect(asked()).toBe(askedBefore)
  })
})

describe("nameForType", () => {
  it("keeps a name the server takes, and swaps or adds the extension otherwise", () => {
    expect(nameForType("a.JPG", "photo", "image/jpeg")).toBe("a.JPG")
    expect(nameForType("a.b.heic", "photo", "image/jpeg")).toBe("a.b.jpg")
    expect(nameForType(".png", "photo", "image/jpeg")).toBe("photo.jpg")
    expect(nameForType("", "video", "video/mp4")).toBe("video.mp4")
    expect(nameForType("notes.heic", "document", "image/heic")).toBe("notes.heic")
  })
})
