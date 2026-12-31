import { chatId as makeChatId, messageId as makeMessageId } from "@inline/ids"
import { afterEach, describe, expect, it } from "vitest"
import { DbObjectKind, messageKey, type Message } from "../../database/models"
import { bytesEqual } from "../../media/bytes"
import { testBytes } from "../../media/testing/transfer-server"
import type { MediaState, TxId } from "@inline/core-protocol"
import { blobBytes, mediaOf, MediaModelHost } from "./media-host"
import { self } from "./model-host"

/**
 * `media` subscriptions through the real host: a download goes queued,
 * downloading and ready with a Blob handle; an unsubscribed file can be
 * evicted and comes back by downloading again; an expired signed URL is
 * refreshed through `GET_MESSAGES` into the replica; sign-out erases the
 * account's media.
 */

const chat = makeChatId(10)
const SIZE = 700 * 1024

const running: MediaModelHost[] = []
afterEach(async () => {
  for (const host of running.splice(0)) await host.dispose()
})

const photoMedia = (fileUniqueId: string, url: string, size = SIZE) => ({
  media: {
    oneofKind: "photo",
    photo: {
      photo: {
        id: 77n,
        date: 1n,
        format: 1,
        sizes: [{ type: "c", w: 320, h: 240, size, fileUniqueId, cdnUrl: url }],
      },
    },
  },
})

/** A chat whose messages 1..count carry a photo each, cached nowhere. */
const boot = async (count = 1, extra?: (mh: MediaModelHost) => object) => {
  const mh = new MediaModelHost()
  running.push(mh)
  mh.model.addUser(2n, "Ada")
  mh.model.addChat({ id: 10n, title: "Design", participants: [2n] })
  const ids: bigint[] = []
  for (let index = 0; index < count; index++) {
    mh.model.postMessage({ chatId: 10n, fromId: 2n, text: `photo ${index}` })
  }
  for (const message of mh.model.chats.get(10n)!.messages.values()) ids.push(message.id)
  for (const index of ids.keys()) {
    mh.transfers.addFile(`photo-${index}-file`, testBytes(SIZE, index + 1), "image/jpeg")
  }
  await mh.seedDisk([], (db) => {
    for (const [index, id] of ids.entries()) {
      const key = messageKey(chat, makeMessageId(id))
      const message = db.get(db.ref(DbObjectKind.Message, key)) as Message
      db.replace({
        ...message,
        ...(extra
          ? extra(mh)
          : { media: photoMedia(`photo-${index}-file`, mh.transfers.fileUrl(`photo-${index}-file`)) as never }),
      })
    }
  })
  await mh.start()
  return { mh, ids }
}

const ref = (id: bigint) => ({ kind: "message" as const, chatId: chat, messageId: makeMessageId(id), size: "c" })

describe("media subscriptions", () => {
  it("goes queued, downloading and ready, with the bytes as a Blob handle", async () => {
    const { mh, ids } = await boot(5)
    for (let index = 0; index < 5; index++) mh.transfers.httpFault({ kind: "delay", ms: 2_000, times: 2 })
    for (const [index, id] of ids.entries()) {
      mh.ui.subscribeTo(10 + index, { kind: "media", media: ref(id) })
    }
    await mh.until(() => ids.every((_, index) => mediaOf(mh.ui, 10 + index)?.state === "ready"), "all ready")
    const states = new Map<number, MediaState[]>()
    for (const patch of mh.ui.patches) {
      for (const change of patch.resources) {
        if (change.value.kind !== "media") continue
        const seen = states.get(change.sub - 10) ?? []
        if (seen.at(-1) !== change.value.state) seen.push(change.value.state)
        states.set(change.sub - 10, seen)
      }
    }
    // At most four download at once: one waited in the queue.
    const paths = Array.from(states.values(), (seen) => seen.join(" "))
    expect(paths.filter((path) => path === "queued downloading ready")).toHaveLength(1)
    expect(paths.filter((path) => path === "downloading ready")).toHaveLength(4)
    const ready = mediaOf(mh.ui, 10)!
    expect(ready).toMatchObject({ state: "ready", size: SIZE })
    expect(ready.blob).toBeInstanceOf(Blob)
    expect(bytesEqual((await blobBytes(ready.blob))!, testBytes(SIZE, 1))).toBe(true)
  })

  it("keeps a file while subscribed; once released it can be evicted, and a new subscription downloads it again", async () => {
    const { mh, ids } = await boot(1)
    mh.ui.subscribeTo(10, { kind: "media", media: ref(ids[0]!) })
    await mh.until(() => mediaOf(mh.ui, 10)?.state === "ready", "ready")
    const requests = mh.transfers.httpRequests.length
    const media = (mh.host as unknown as { account: { media: { core: import("../../media").MediaCore } } }).account.media.core
    // Over budget while subscribed: the pinned file stays.
    await mh.settleUntil(media.updateSettings({ ...media.settings, cacheBudgetBytes: 1 }))
    expect(media.cache.has({ fileUniqueId: "photo-0-file", variant: "c" })).toBe(true)
    mh.ui.post({ kind: "unsubscribe", sub: 10 })
    await mh.synced()
    await mh.settleUntil(media.cache.evictToBudget())
    expect(media.cache.has({ fileUniqueId: "photo-0-file", variant: "c" })).toBe(false)
    await mh.settleUntil(media.updateSettings({ ...media.settings, cacheBudgetBytes: 1 << 30 }))
    mh.ui.subscribeTo(11, { kind: "media", media: ref(ids[0]!) })
    await mh.until(() => mediaOf(mh.ui, 11)?.state === "ready", "ready again")
    expect(mh.transfers.httpRequests.length).toBeGreaterThan(requests)
  })

  it("is not said to be absent before the device was looked through: a page keeps what it has when another tab's core takes over", async () => {
    const { mh, ids } = await boot(1)
    mh.ui.subscribeTo(10, { kind: "media", media: ref(ids[0]!) })
    await mh.until(() => mediaOf(mh.ui, 10)?.state === "ready", "ready")
    const said = () =>
      mh.ui.patches.flatMap((patch) => patch.resources.flatMap(({ sub, value }) => (sub === 11 && value.kind === "media" ? [value.state] : [])))
    // The file is here and only has to be read.
    mh.ui.subscribeTo(11, { kind: "media", media: ref(ids[0]!) })
    await mh.until(() => said().includes("ready"), "read")
    expect(said()).toEqual(["ready"])
    // One that is nowhere is said to be absent all the same.
    mh.ui.subscribeTo(12, { kind: "media", media: ref(999n) })
    await mh.until(() => mediaOf(mh.ui, 12) !== undefined, "looked")
    expect(mediaOf(mh.ui, 12)).toEqual({ kind: "media", state: "absent" })
  })

  it("says what the downloads take, clears them, and keeps the limit it is given", async () => {
    const { mh, ids } = await boot(1)
    mh.ui.subscribeTo(10, { kind: "media", media: ref(ids[0]!) })
    await mh.until(() => mediaOf(mh.ui, 10)?.state === "ready", "ready")
    mh.ui.post({ kind: "unsubscribe", sub: 10 })
    await mh.synced()
    const ask = async (tx: string, change: { clear?: boolean; limitBytes?: number }) => {
      mh.intent(tx as TxId, { kind: "cachedMedia", ...change })
      return (await mh.final(tx as TxId)).cachedMedia
    }
    expect(await ask("look", {})).toEqual({ bytes: SIZE, limitBytes: 1_000_000_000 })
    expect(await ask("limit", { limitBytes: 5_000_000_000 })).toEqual({ bytes: SIZE, limitBytes: 5_000_000_000 })
    expect(await ask("clear", { clear: true })).toEqual({ bytes: 0, limitBytes: 5_000_000_000 })
  })

  it("refreshes an expired signed URL through GET_MESSAGES, and the row carries the fresh one", async () => {
    const { mh, ids } = await boot(1)
    const id = ids[0]!
    mh.transfers.expireLinks()
    mh.respond = (_method, input) => {
      if (input.oneofKind !== "getMessages") return undefined
      const message = mh.model.chats.get(10n)!.messages.get(id)!
      return {
        result: {
          oneofKind: "getMessages",
          getMessages: {
            messages: [
              {
                id,
                chatId: 10n,
                fromId: message.fromId,
                peerId: { type: { oneofKind: "chat", chat: { chatId: 10n } } },
                date: BigInt(message.date),
                message: message.text,
                out: false,
                media: photoMedia("photo-0-file", mh.transfers.fileUrl("photo-0-file")),
              },
            ],
          },
        } as never,
      }
    }
    mh.ui.subscribeTo(2, { kind: "chatWindow", chatId: chat, anchor: "latest" })
    mh.ui.subscribeTo(10, { kind: "media", media: ref(id) })
    await mh.until(() => mediaOf(mh.ui, 10)?.state === "ready", "ready after refresh")
    expect(mh.extraRpcs.filter((rpc) => rpc.input.oneofKind === "getMessages")).toHaveLength(1)
    await mh.until(() => {
      const row = mh.ui.rows(2).find((candidate) => candidate.kind === "message" && candidate.messageId === makeMessageId(id))
      const size = row?.kind === "message" && row.media?.kind === "photo" ? row.media.photo.sizes[0] : undefined
      return size?.cdnUrl === mh.transfers.fileUrl("photo-0-file")
    }, "row carries the fresh URL")
  })

  describe("a stream", () => {
    const answerWith = (mh: MediaModelHost, id: bigint, url: () => string) => {
      mh.respond = (_method, input) => {
        if (input.oneofKind !== "getMessages") return undefined
        const message = mh.model.chats.get(10n)!.messages.get(id)!
        const fresh = {
          id,
          chatId: 10n,
          fromId: message.fromId,
          peerId: { type: { oneofKind: "chat", chat: { chatId: 10n } } },
          date: BigInt(message.date),
          message: message.text,
          out: false,
          media: photoMedia("photo-0-file", url()),
        }
        return { result: { oneofKind: "getMessages", getMessages: { messages: [fresh] } } as never }
      }
    }
    const asked = (mh: MediaModelHost) => mh.extraRpcs.filter((rpc) => rpc.input.oneofKind === "getMessages").length
    const answered = (mh: MediaModelHost, sub: number) =>
      mh.until(() => mediaOf(mh.ui, sub)?.url !== undefined || mediaOf(mh.ui, sub)?.state === "ready", `stream ${sub}`)

    it("is the message's link and no download, a new link for one that was refused, and the file once it is here", async () => {
      const { mh, ids } = await boot(1)
      const media = ref(ids[0]!)
      const first = mh.transfers.fileUrl("photo-0-file")
      mh.ui.subscribeTo(10, { kind: "media", media, priority: "stream" })
      await answered(mh, 10)
      expect(mediaOf(mh.ui, 10)).toMatchObject({ state: "absent", url: first })
      expect([asked(mh), mh.transfers.httpRequests.length]).toEqual([0, 0])

      mh.transfers.expireLinks()
      answerWith(mh, ids[0]!, () => mh.transfers.fileUrl("photo-0-file"))
      mh.ui.subscribeTo(11, { kind: "media", media, priority: "stream", refused: first })
      await answered(mh, 11)
      expect(mediaOf(mh.ui, 11)?.url).toBe(mh.transfers.fileUrl("photo-0-file"))
      expect(asked(mh)).toBe(1)
      // What plays from a link keeps it, whatever the message's is by now.
      expect(mediaOf(mh.ui, 10)?.url).toBe(first)

      mh.ui.subscribeTo(12, { kind: "media", media, priority: "opened" })
      await mh.until(() => mediaOf(mh.ui, 12)?.state === "ready", "downloaded")
      mh.ui.subscribeTo(13, { kind: "media", media, priority: "stream" })
      await answered(mh, 13)
      expect(mediaOf(mh.ui, 13)).toMatchObject({ state: "ready", size: SIZE })
    })

    it("replaces a link that has ended before it is used", async () => {
      const ends = (seconds: number) => `https://media.test/file?id=photo-0-file&exp=${Math.floor(Date.now() / 1000) + seconds}`
      const { mh, ids } = await boot(1, () => ({ media: photoMedia("photo-0-file", ends(-60)) as never }))
      const fresh = ends(7 * 24 * 3600)
      answerWith(mh, ids[0]!, () => fresh)
      mh.ui.subscribeTo(10, { kind: "media", media: ref(ids[0]!), priority: "stream" })
      await answered(mh, 10)
      expect([mediaOf(mh.ui, 10)?.url, asked(mh)]).toEqual([fresh, 1])
    })
  })

  it("refreshes an expired image of a block, and of a link preview, the same way", async () => {
    const embeds = (host: MediaModelHost) => {
      const photoOf = (file: string) => photoMedia(file, host.transfers.fileUrl(file)).media.photo.photo
      const image = { kind: { oneofKind: "image", image: { state: { oneofKind: "ready", ready: photoOf("photo-0-file") } } } }
      const urlPreview = { id: 6n, url: "https://example.com", title: "A page", photo: photoOf("photo-1-file") }
      return {
        blockContent: { version: 1, blocks: [{ kind: { oneofKind: "quote", quote: { children: [image] } } }] },
        attachments: { attachments: [{ id: 5n, attachment: { oneofKind: "urlPreview", urlPreview } }] },
      }
    }
    const { mh, ids } = await boot(2, embeds)
    const id = ids[0]!
    const answer = () => {
      const message = mh.model.chats.get(10n)!.messages.get(id)!
      return {
        id,
        chatId: 10n,
        fromId: message.fromId,
        peerId: { type: { oneofKind: "chat", chat: { chatId: 10n } } },
        date: BigInt(message.date),
        message: message.text,
        out: false,
        ...embeds(mh),
      }
    }
    mh.respond = (_method, input) =>
      input.oneofKind === "getMessages" ? { result: { oneofKind: "getMessages", getMessages: { messages: [answer()] } } as never } : undefined
    mh.transfers.expireLinks()
    for (const [sub, photoFile] of [[10, "photo-0-file"], [11, "photo-1-file"]] as const) {
      mh.ui.subscribeTo(sub, { kind: "media", media: { ...ref(id), photoFile }, priority: "opened" })
    }
    await mh.until(() => [10, 11].every((sub) => mediaOf(mh.ui, sub)?.state === "ready"), "ready after refresh")
    expect(bytesEqual((await blobBytes(mediaOf(mh.ui, 11)!.blob!))!, testBytes(SIZE, 2))).toBe(true)
    mh.ui.subscribeTo(12, { kind: "media", media: { ...ref(id), photoFile: "not-in-the-message" } })
    await mh.synced()
    expect(mediaOf(mh.ui, 12)?.state).toBe("absent")
  })

  it("sign-out erases the account's cached media and upload jobs", async () => {
    const { mh, ids } = await boot(1)
    mh.ui.subscribeTo(10, { kind: "media", media: ref(ids[0]!) })
    await mh.until(() => mediaOf(mh.ui, 10)?.state === "ready", "ready")
    mh.transfers.fault({ method: 118 as never, kind: "hold-before", times: 100 })
    mh.intent("a", {
      kind: "attachFile",
      attachmentId: "a".repeat(24),
      file: new Blob([testBytes(2 * 512 * 1024) as Uint8Array<ArrayBuffer>]),
      fileName: "notes.bin",
      mimeType: "application/octet-stream",
    })
    await mh.final("a")
    expect((await mh.bytes.list(`accounts/u${self}/`)).length).toBeGreaterThan(0)
    mh.ui.post({ kind: "session", action: "signOut" })
    await mh.until(() => mh.ui.core(1)?.phase === "signedOut", "signed out")
    expect(await mh.bytes.list(`accounts/u${self}/`)).toEqual([])
    // The subscription stays, empty: the Blob it held is gone with the account.
    expect(mediaOf(mh.ui, 10)).toEqual({ kind: "media", state: "absent" })
  })

  it("warms nearby files from hints, within the auto-download limits", async () => {
    const { mh, ids } = await boot(1)
    mh.intent("h", { kind: "mediaHints", nearby: [ref(ids[0]!)] })
    expect((await mh.final("h")).status).toBe("confirmed")
    const media = (mh.host as unknown as { account: { media: { core: import("../../media").MediaCore } } }).account.media.core
    await mh.until(() => media.cache.has({ fileUniqueId: "photo-0-file", variant: "c" }), "warmed")
  })

  it("answers a malformed media reference as an empty subscription", async () => {
    const { mh } = await boot(1)
    mh.ui.subscribeTo(10, { kind: "media", media: { kind: "message", chatId: chat, messageId: "x" as never } })
    await mh.synced()
    expect(mediaOf(mh.ui, 10)).toEqual({ kind: "media", state: "absent" })
  })
})
