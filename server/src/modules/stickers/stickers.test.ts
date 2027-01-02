import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test"
import {
  InputMedia, type InputPeer, type InputSticker, type Message, type Update, type UpdateStickerLibraryInput,
} from "@inline-chat/protocol/core"
import { asc, eq, sql } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import {
  documents, files, messages, photoSizes, photos, stickerPacks, stickerReports, stickers, userStickerPacks, userStickers, type DbUser,
} from "@in/server/db/schema"
import { forwardMessages } from "@in/server/functions/messages.forwardMessages"
import { getChatHistory } from "@in/server/functions/messages.getChatHistory"
import { applicationBackgroundWork } from "@in/server/lifecycle/backgroundWork"
import { resolveDownloadFile } from "@in/server/modules/files/downloadAccess"
import { Notifications } from "@in/server/modules/notifications/notifications"
import { sendMessage } from "@in/server/realtime/handlers/messages.sendMessage"
import { getStickerLibraryHandler } from "@in/server/realtime/handlers/stickers"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { RealtimeUpdates } from "@in/server/realtime/message"
import type { HandlerContext } from "@in/server/realtime/types"
import { backfillContentBatch, contentTables, remainingPlaintext } from "../../../scripts/helpers/content-backfill"
import { getStickerPack, updateLibrary } from "./library"
import type { PreparedSticker } from "./media/prepare"
import { StickerFileError } from "./media/webm"
import { deletePack, importTelegramPack, reportPack, savePack, takeDownPack } from "./packs"
import { loadLibrary } from "./stickersModel"
import type { TelegramStickerSet, TelegramStickerSource } from "./telegram"
import { runStickerWorkerOnce, type StickerWorkerDeps } from "./worker"

const createUser = (label: string) => testUtils.createUser(`${label}-${crypto.randomUUID()}@example.com`)
const callerOf = (user: DbUser) => ({ userId: user.id, sessionId: 1 })
const contextOf = (user: DbUser) => ({ userId: user.id, sessionId: 1 }) as HandlerContext

const telegram = (set: () => TelegramStickerSet | undefined): TelegramStickerSource & { reads: number } => ({
  reads: 0,
  async getStickerSet() { this.reads++; return set() },
  async getFile(fileId) { return fileId === "gone" ? undefined : new TextEncoder().encode(fileId) },
})

const prepared: PreparedSticker = { format: "lottie", width: 512, height: 512, file: new Uint8Array(9), still: new Uint8Array(3) }

const workerDeps = (source?: TelegramStickerSource): StickerWorkerDeps => ({
  telegram: source,
  readDocument: async (id) => new TextEncoder().encode(`document ${id}`),
  prepare: async (bytes) => {
    if (new TextDecoder().decode(bytes).includes("bad")) throw new StickerFileError("bad")
    return prepared
  },
  store: async (sticker, userId) => {
    const [file] = await db.insert(files).values({
      fileUniqueId: `sticker_${crypto.randomUUID()}`, userId, fileType: "document", fileSize: sticker.file.length,
    }).returning()
    const [still] = await db.insert(files).values({
      fileUniqueId: `still_${crypto.randomUUID()}`, userId, fileType: "photo", fileSize: sticker.still.length,
    }).returning()
    const [photo] = await db.insert(photos).values({ format: "png", width: 512, height: 512 }).returning()
    await db.insert(photoSizes).values({ fileId: still!.id, photoId: photo!.id, size: "f", width: 512, height: 512 })
    return { fileId: file!.id, photoId: photo!.id }
  },
})

const link = "https://t.me/addstickers/HotCherry"
const setOf = (...items: [string, string][]): TelegramStickerSet => ({
  name: "HotCherry", title: "Hot Cherry", stickers: items.map(([fileId, emoji]) => ({ fileId, uniqueId: `u-${fileId}`, emoji })),
})

/** A pack in `user`'s library with every sticker ready. */
const importPack = async (user: DbUser, set = setOf(["a", "🍒"], ["b", "😀"])) => {
  const source = telegram(() => set)
  const pack = await importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), source)
  await runStickerWorkerOnce(100, workerDeps(source))
  return getStickerPack({ pack: { oneofKind: "packId", packId: pack.id } }, callerOf(user)).then((result) => ({
    pack: result.pack!, stickers: result.stickers,
  }))
}

const createDocument = async (userId: number) => {
  const [file] = await db.insert(files).values({
    fileUniqueId: `doc_${crypto.randomUUID()}`, userId, fileType: "document", fileSize: 100,
  }).returning()
  const [document] = await db.insert(documents).values({ fileId: file!.id }).returning()
  return BigInt(document!.id)
}
const fromDocument = (documentId: bigint, emoji = "🐟"): InputSticker => ({
  source: { oneofKind: "documentId", documentId }, emojis: [emoji], keywords: ["Fish "],
})
const fromSticker = (stickerId: bigint, emoji = "🐟"): InputSticker => ({
  source: { oneofKind: "stickerId", stickerId }, emojis: [emoji], keywords: [],
})

const makePack = (maker: DbUser) => createDocument(maker.id).then((document) => savePack({
  randomId: newRandomId(), title: "Fish", stickers: [fromDocument(document)], rightsConfirmed: true,
}, callerOf(maker)))

const selfPeer = async (user: DbUser): Promise<InputPeer> => {
  const chat = await testUtils.createPrivateChat(user, user)
  return { type: { oneofKind: "chat", chat: { chatId: BigInt(chat!.id) } } }
}
const newRandomId = () => BigInt(Math.floor(Math.random() * 2 ** 50))
const sendSticker = (user: DbUser, peerId: InputPeer, stickerId: bigint, randomId = newRandomId()) => sendMessage({
  peerId,
  randomId,
  media: InputMedia.create({ media: { oneofKind: "sticker", sticker: { stickerId } } }),
}, contextOf(user))
const sentMessage = (updates: Update[]): Message =>
  updates.flatMap((update) => update.update.oneofKind === "newMessage" ? [update.update.newMessage.message!] : [])[0]!
const history = async (user: DbUser, peerId: InputPeer) =>
  (await getChatHistory({ peerId }, testUtils.functionContext({ userId: user.id, sessionId: 1 }))).messages

beforeAll(() => { process.env["STICKERS_ENABLED"] = "true" })
afterAll(() => { delete process.env["STICKERS_ENABLED"] })

describe("a server with stickers off", () => {
  setupTestLifecycle()

  test("refuses new packs and stickers, and still shows and forwards what was sent", async () => {
    const user = await createUser("early")
    const { stickers: [sticker] } = await importPack(user)
    const peerId = await selfPeer(user)
    await sendSticker(user, peerId, sticker!.id)
    const [message] = await history(user, peerId)
    process.env["STICKERS_ENABLED"] = ""
    try {
      const off = "aren't available yet"
      const source = telegram(() => setOf(["a", "🍒"]))
      await expect(importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), source)).rejects.toThrow(off)
      await expect(savePack({ randomId: 81n, title: "Fish", stickers: [], rightsConfirmed: true }, callerOf(user))).rejects.toThrow(off)
      await expect(sendSticker(user, peerId, sticker!.id)).rejects.toThrow("isn't available")
      expect(source.reads).toBe(0)
      await forwardMessages({ fromPeerId: peerId, toPeerId: peerId, messageIds: [message!.id] }, testUtils.functionContext({ userId: user.id, sessionId: 1 }))
      expect((await history(user, peerId)).map((shown) => shown.sticker?.id)).toEqual([sticker!.id, sticker!.id])
    } finally {
      process.env["STICKERS_ENABLED"] = "true"
    }
  })
})

describe("Telegram packs", () => {
  setupTestLifecycle()

  test("fill as their stickers are prepared, and leave out bad ones", async () => {
    const user = await createUser("import")
    const source = telegram(() => setOf(["a", "🍒"], ["bad", "😡"], ["gone", "👻"], ["b", "😀"]))
    const started = await importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), source)
    expect(started).toMatchObject({ title: "Hot Cherry", count: 0, pending: 4, added: true, editable: false, sourceUrl: link })

    await runStickerWorkerOnce(100, workerDeps(source))
    const { pack, stickers: ready } = await getStickerPack({ pack: { oneofKind: "slug", slug: started.slug } }, callerOf(user))
    expect(pack).toMatchObject({ count: 2, pending: 0, failed: 2 })
    expect(pack!.version).toBeGreaterThan(started.version)
    expect(ready.map((sticker) => sticker.emojis)).toEqual([["🍒"], ["😀"]])
    expect(ready[0]).toMatchObject({ packId: pack!.id, format: 3, w: 512, h: 512, size: 9 })
    expect(pack!.cover).toEqual(ready[0]!)
  })

  test("are shared by everyone who imports them, and follow Telegram's changes", async () => {
    const [first, second] = await Promise.all([createUser("first"), createUser("second")])
    let set = setOf(["a", "🍒"], ["b", "😀"])
    const source = telegram(() => set)
    const input = { url: link, rightsConfirmed: true }
    const original = await importTelegramPack(input, callerOf(first), source)
    await runStickerWorkerOnce(100, workerDeps(source))
    const before = await getStickerPack({ pack: { oneofKind: "packId", packId: original.id } }, callerOf(first))

    const same = await importTelegramPack({ ...input, url: "tg://addstickers?set=hotcherry" }, callerOf(second), source)
    expect([same.id, same.count, same.added, source.reads]).toEqual([original.id, 2, true, 1])

    await db.execute(`update sticker_packs set refreshed_at = now() - interval '1 day'`)
    set = setOf(["c", "🐟"], ["a", "🍓"])
    await importTelegramPack(input, callerOf(second), source)
    await runStickerWorkerOnce(100, workerDeps(source))
    const after = await getStickerPack({ pack: { oneofKind: "packId", packId: original.id } }, callerOf(second))
    expect(after.stickers.map((sticker) => sticker.emojis[0])).toEqual(["🐟", "🍓"])
    expect(after.stickers[1]!.id).toBe(before.stickers[0]!.id)
  })

  test("need a real link, a pack, and the user's word", async () => {
    const user = await createUser("refused")
    const run = (url: string, rightsConfirmed: boolean, source?: TelegramStickerSource) =>
      importTelegramPack({ url, rightsConfirmed }, callerOf(user), source)
    await expect(run("https://example.com/x", true, telegram(() => undefined))).rejects.toThrow("Telegram sticker pack")
    await expect(run(link, false, telegram(() => setOf(["a", "🍒"])))).rejects.toThrow()
    await expect(run(link, true, telegram(() => undefined))).rejects.toThrow("no sticker pack")
  })

  test("retry a sticker that failed for another reason", async () => {
    const user = await createUser("retry")
    const source = telegram(() => setOf(["a", "🍒"]))
    const { id } = await importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), source)
    await runStickerWorkerOnce(100, { ...workerDeps(source), prepare: async () => { throw new Error("storage is down") } })
    const [waiting] = await db.select().from(stickers).where(eq(stickers.packId, id))
    expect([waiting!.state, waiting!.attempts, waiting!.dueAt > new Date()]).toEqual(["pending", 1, true])
    expect(await runStickerWorkerOnce(100, workerDeps(source))).toEqual([])
    await db.update(stickers).set({ dueAt: new Date(0) })
    await runStickerWorkerOnce(100, workerDeps(source))
    expect((await db.select().from(stickers))[0]!.state).toBe("ready")
  })

  test("stop being tried when every try was cut off", async () => {
    const user = await createUser("crash")
    const source = telegram(() => setOf(["a", "🍒"]))
    await importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), source)
    await db.update(stickers).set({ attempts: 8 })
    let prepares = 0
    await runStickerWorkerOnce(1, { ...workerDeps(source), prepare: async () => { prepares++; return prepared } })
    expect([(await db.select().from(stickers))[0]!.state, prepares]).toEqual(["failed", 0])
  })

  test("wait without losing a try when Telegram is busy or the server stops", async () => {
    const user = await createUser("busy")
    const source = telegram(() => setOf(["a", "🍒"]))
    await importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), source)
    const row = async () => (await db.select().from(stickers))[0]!
    await runStickerWorkerOnce(1, { ...workerDeps(source), prepare: async () => { throw RealtimeRpcError.RateLimit(60) } })
    const waiting = await row()
    expect([waiting.state, waiting.attempts, waiting.leaseToken]).toEqual(["pending", 0, null])
    expect(waiting.dueAt.getTime()).toBeGreaterThan(Date.now() + 50_000)

    await db.update(stickers).set({ dueAt: new Date(0) })
    await runStickerWorkerOnce(1, {
      ...workerDeps(source), signal: AbortSignal.abort(), prepare: async () => { throw new Error("stopped") },
    })
    const stopped = await row()
    expect([stopped.state, stopped.attempts, stopped.dueAt <= new Date()]).toEqual(["pending", 0, true])
  })

  test("keep their version when Telegram has nothing new", async () => {
    const user = await createUser("same")
    const { pack } = await importPack(user)
    const again = async (set: TelegramStickerSet) => {
      await db.execute(`update sticker_packs set refreshed_at = now() - interval '1 day'`)
      return importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), telegram(() => set))
    }
    expect((await again(setOf(["a", "🍒"], ["b", "😀"]))).version).toBe(pack.version)
    expect((await again(setOf(["b", "😀"], ["a", "🍒"]))).version).toBe(pack.version + 1)
  })

  test("can't come back once taken down", async () => {
    const user = await createUser("takedown")
    const { pack, stickers: [sticker] } = await importPack(user)
    const peerId = await selfPeer(user)
    await sendSticker(user, peerId, sticker!.id)
    expect(await resolveDownloadFile("", user.id, undefined, undefined, { stickerId: sticker!.id, still: false })).toBeDefined()

    await takeDownPack(pack.id)
    expect((await loadLibrary(user.id)).packs).toEqual([])
    expect(await resolveDownloadFile("", user.id, undefined, undefined, { stickerId: sticker!.id, still: false })).toBeUndefined()
    // The still goes too, even for someone who kept its id. Its file belongs to the importer, so another person asks.
    const reader = await createUser("reader")
    const shared = await testUtils.createPrivateChat(user, reader)
    const sharedPeer: InputPeer = { type: { oneofKind: "chat", chat: { chatId: BigInt(shared!.id) } } }
    await forwardMessages({ fromPeerId: peerId, toPeerId: sharedPeer, messageIds: [1n] }, testUtils.functionContext({ userId: user.id, sessionId: 1 }))
    expect((await history(reader, sharedPeer))[0]).toMatchObject({ message: "This sticker was removed", sticker: undefined })
    const [message] = await history(user, peerId)
    expect([message!.message, message!.media, message!.sticker, message!.isSticker]).toEqual(["This sticker was removed", undefined, undefined, false])
    await expect(sendSticker(user, peerId, sticker!.id)).rejects.toThrow("isn't available")
    await expect(importTelegramPack({ url: link, rightsConfirmed: true }, callerOf(user), telegram(() => setOf(["a", "🍒"])))).rejects.toThrow("removed")
  })
})

describe("made packs", () => {
  setupTestLifecycle()

  test("are made once, changed by their maker, and deleted from every library", async () => {
    const [maker, other] = await Promise.all([createUser("maker"), createUser("other")])
    const [one, two] = [await createDocument(maker.id), await createDocument(maker.id)]
    const input = { randomId: 77n, title: " Fish ", stickers: [fromDocument(one), fromDocument(two, "🐠")], rightsConfirmed: true }
    const made = await savePack(input, callerOf(maker))
    expect(made).toMatchObject({ id: 77n, title: "Fish", pending: 2, editable: true, added: true, sourceUrl: undefined })
    expect((await savePack(input, callerOf(maker))).id).toBe(77n)
    expect(await db.select().from(stickers)).toHaveLength(2)

    await runStickerWorkerOnce(100, workerDeps())
    const get = (user: DbUser) => getStickerPack({ pack: { oneofKind: "packId", packId: 77n } }, callerOf(user))
    const { stickers: [first, second] } = await get(maker)
    expect(first!.keywords).toEqual(["fish"])

    // Reordered, one emoji changed, one more added; then one left out.
    const three = await createDocument(maker.id)
    const change = { packId: 77n, title: "Fishes", rightsConfirmed: true }
    const promisedAt = async () => (await db.select({ at: stickerPacks.rightsConfirmedAt }).from(stickerPacks))[0]!.at.getTime()
    const atFirst = await promisedAt()
    await Bun.sleep(5)
    await savePack({ ...change, stickers: [fromSticker(second!.id, "🐡"), fromSticker(first!.id), fromDocument(three)] }, callerOf(maker))
    const later = await promisedAt()
    expect(later).toBeGreaterThan(atFirst)
    await runStickerWorkerOnce(100, workerDeps())
    expect((await get(maker)).stickers.map((sticker) => sticker.emojis[0])).toEqual(["🐡", "🐟", "🐟"])
    await savePack({ ...change, stickers: [fromSticker(first!.id)] }, callerOf(maker))
    expect(await promisedAt()).toBe(later)
    expect((await get(maker)).stickers.map((sticker) => sticker.id)).toEqual([first!.id])

    expect((await get(other)).pack).toMatchObject({ editable: false, added: false })
    await updateLibrary({ change: { oneofKind: "addPack", addPack: 77n } }, callerOf(other))
    await expect(savePack({ ...change, stickers: [] }, callerOf(other))).rejects.toThrow("isn't available")
    await expect(deletePack(77n, callerOf(other))).rejects.toThrow("isn't available")

    // A sticker someone sent stays in its message after the pack is gone, and can be forwarded but not sent anew.
    const peerId = await selfPeer(other)
    await sendSticker(other, peerId, first!.id)
    await deletePack(77n, callerOf(maker))
    expect((await loadLibrary(other.id)).packs).toEqual([])
    const [message] = await history(other, peerId)
    expect(message!.sticker!.id).toBe(first!.id)
    await expect(sendSticker(other, peerId, first!.id)).rejects.toThrow("isn't available")
    await forwardMessages({ fromPeerId: peerId, toPeerId: peerId, messageIds: [message!.id] }, testUtils.functionContext({ userId: other.id, sessionId: 1 }))
    expect((await history(other, peerId)).map((copy) => copy.sticker?.id)).toEqual([first!.id, first!.id])
  })

  test("have their stickers once when a new pack is sent again with other uploads", async () => {
    const maker = await createUser("again")
    const save = async () => savePack({
      randomId: 80n, title: "Fish", stickers: [fromDocument(await createDocument(maker.id))], rightsConfirmed: true,
    }, callerOf(maker))
    await save()
    await save()
    await runStickerWorkerOnce(100, workerDeps())
    expect((await getStickerPack({ pack: { oneofKind: "packId", packId: 80n } }, callerOf(maker))).stickers).toHaveLength(1)
  })

  test("keep stickers still being prepared when edited, and try failed ones again", async () => {
    const maker = await createUser("early")
    const [one, two, three] = [await createDocument(maker.id), await createDocument(maker.id), await createDocument(maker.id)]
    await savePack({
      randomId: 78n, title: "Fish", rightsConfirmed: true, stickers: [fromDocument(one, "1️⃣"), fromDocument(two, "2️⃣"), fromDocument(three, "3️⃣")],
    }, callerOf(maker))
    await runStickerWorkerOnce(1, workerDeps())
    const get = async () => getStickerPack({ pack: { oneofKind: "packId", packId: 78n } }, callerOf(maker))
    const { stickers: ready } = await get()
    expect(ready).toHaveLength(1)
    await savePack({ packId: 78n, title: "Renamed", stickers: [fromSticker(ready[0]!.id, "1️⃣")], rightsConfirmed: true }, callerOf(maker))

    await runStickerWorkerOnce(1, { ...workerDeps(), prepare: async () => { throw new StickerFileError("bad") } })
    await runStickerWorkerOnce(100, workerDeps())
    const after = await get()
    expect(after.stickers.map((sticker) => sticker.emojis[0])).toEqual(["1️⃣", "3️⃣"])
    expect(after.pack!.failed).toBe(1)
    await savePack({
      packId: 78n, title: "Renamed", rightsConfirmed: true,
      stickers: [...after.stickers.map((sticker) => fromSticker(sticker.id, sticker.emojis[0])), fromDocument(two, "2️⃣")],
    }, callerOf(maker))
    await runStickerWorkerOnce(100, workerDeps())
    expect((await get()).stickers.map((sticker) => sticker.emojis[0])).toEqual(["1️⃣", "3️⃣", "2️⃣"])
  })

  test("refuse other people's files, wrong emoji, and stickers of other packs", async () => {
    const [maker, other] = await Promise.all([createUser("maker"), createUser("other")])
    const [mine, theirs] = [await createDocument(maker.id), await createDocument(other.id)]
    const save = (item: InputSticker, rightsConfirmed = true) =>
      savePack({ randomId: 5n, title: "Pack", stickers: [item], rightsConfirmed }, callerOf(maker))
    await expect(save(fromDocument(theirs))).rejects.toThrow()
    await expect(save(fromDocument(mine), false)).rejects.toThrow()
    for (const emoji of ["", "a", "1", "😀😀", "😀 a"]) await expect(save(fromDocument(mine, emoji))).rejects.toThrow("emoji")
    const { stickers: [imported] } = await importPack(other)
    await expect(save(fromSticker(imported!.id))).rejects.toThrow()
    expect((await loadLibrary(maker.id)).packs).toEqual([])
    for (const emoji of ["❤️", "👨‍👩‍👧", "🇩🇪", "1️⃣", "👍🏽"]) {
      await savePack({ randomId: 6n, title: "Pack", stickers: [fromDocument(mine, emoji)], rightsConfirmed: true }, callerOf(maker))
    }
  })
})

describe("the library", () => {
  setupTestLifecycle()

  test("keeps packs in order with new ones first", async () => {
    const user = await createUser("order")
    for (const id of [1n, 2n, 3n]) {
      await savePack({ randomId: id, title: `Pack ${id}`, stickers: [fromDocument(await createDocument(user.id))], rightsConfirmed: true }, callerOf(user))
    }
    const order = async () => (await loadLibrary(user.id)).packs.map((pack) => pack.id)
    const change = (value: Parameters<typeof updateLibrary>[0]["change"]) => updateLibrary({ change: value }, callerOf(user))
    expect(await order()).toEqual([3n, 2n, 1n])
    await change({ oneofKind: "orderPacks", orderPacks: { packIds: [1n, 99n, 3n] } })
    expect(await order()).toEqual([1n, 3n, 2n])
    await change({ oneofKind: "addPack", addPack: 2n })
    expect(await order()).toEqual([2n, 1n, 3n])
    await change({ oneofKind: "removePack", removePack: 1n })
    expect(await order()).toEqual([2n, 3n])
    await expect(change({ oneofKind: "addPack", addPack: 99n })).rejects.toThrow("isn't available")
  })

  test("remembers favorites and what was sent, and its hash follows", async () => {
    const user = await createUser("recents")
    const { stickers: [first, second] } = await importPack(user)
    const peerId = await selfPeer(user)
    const change = (value: Parameters<typeof updateLibrary>[0]["change"]) => updateLibrary({ change: value }, callerOf(user))
    const start = await loadLibrary(user.id)
    const ask = (hash?: bigint) => getStickerLibraryHandler({ hash }, contextOf(user))
    expect((await ask()).library).toEqual(start)
    expect((await ask(start.hash)).library).toBeUndefined()

    await sendSticker(user, peerId, first!.id)
    await sendSticker(user, peerId, second!.id)
    await applicationBackgroundWork.waitForIdle()
    const used = await loadLibrary(user.id)
    expect(used.recents.map((sticker) => sticker.id)).toEqual([second!.id, first!.id])
    expect(used.hash).not.toBe(start.hash)
    expect((await ask(start.hash)).library).toEqual(used)

    const liked = await change({ oneofKind: "addFavorite", addFavorite: first!.id })
    expect(liked.favorites.map((sticker) => sticker.id)).toEqual([first!.id])
    expect((await change({ oneofKind: "removeRecent", removeRecent: second!.id })).recents.map((sticker) => sticker.id)).toEqual([first!.id])
    const cleared = await change({ oneofKind: "clearRecents", clearRecents: {} })
    expect([cleared.recents.length, cleared.favorites.length]).toEqual([0, 1])
    expect((await change({ oneofKind: "removeFavorite", removeFavorite: first!.id })).favorites).toEqual([])
    await expect(change({ oneofKind: "addFavorite", addFavorite: 1n })).rejects.toThrow("isn't available")
    expect(await db.select().from(userStickers)).toEqual([])
  })
})

describe("room in the library", () => {
  setupTestLifecycle()

  const fill = async (user: DbUser, stickerId: bigint) => {
    const ids = Array.from({ length: 200 }, (_, at) => BigInt(at + 1))
    await db.insert(stickerPacks).values(ids.map((id) => ({
      id, slug: `slug-${id}`, title: "Full", creatorId: user.id, rightsConfirmedAt: new Date(),
    })))
    await db.insert(userStickerPacks).values(ids.map((packId, position) => ({ userId: user.id, packId, position })))
    await db.insert(stickers).values(ids.map((id) => ({ id, packId: id, position: 0, emojis: ["🐟"], keywords: [] })))
    await db.insert(userStickers).values(ids.map((id) => ({ userId: user.id, stickerId: id, favoriteAt: new Date() })))
    const change = (change: UpdateStickerLibraryInput["change"]) => updateLibrary({ change }, callerOf(user))
    return { ids, favorite: () => change({ oneofKind: "addFavorite", addFavorite: stickerId }) }
  }

  test("isn't taken by packs and favorites that were taken down", async () => {
    const [user, other] = await Promise.all([createUser("collector"), createUser("other")])
    const { pack, stickers: [sticker] } = await importPack(other)
    const { ids, favorite } = await fill(user, sticker!.id)
    const add = () => updateLibrary({ change: { oneofKind: "addPack", addPack: pack.id } }, callerOf(user))
    await expect(add()).rejects.toThrow("full")
    await expect(favorite()).rejects.toThrow("full")
    await takeDownPack(ids[0]!)
    // Deleted while it was being added, so its row stayed.
    await db.update(stickerPacks).set({ deletedAt: new Date() }).where(eq(stickerPacks.id, ids[1]!))
    expect((await add()).packs).toHaveLength(199)
    expect((await favorite()).favorites.map((shown) => shown.id)).toEqual([sticker!.id])
    // Exactly two places came free.
    const more = async (id: bigint) => {
      await db.insert(stickerPacks).values({ id, slug: `slug-${id}`, title: "More", creatorId: user.id, rightsConfirmedAt: new Date() })
      return updateLibrary({ change: { oneofKind: "addPack", addPack: id } }, callerOf(user))
    }
    expect((await more(998n)).packs).toHaveLength(200)
    await expect(more(999n)).rejects.toThrow("full")
  })

  test("keeps no row for a sticker that is neither a favorite nor recent", async () => {
    const user = await createUser("tidy")
    const { stickers: [one, two] } = await importPack(user)
    const change = (change: UpdateStickerLibraryInput["change"]) => updateLibrary({ change }, callerOf(user))
    const kept = async () => (await db.select({ id: userStickers.stickerId }).from(userStickers)).map((row) => row.id)
    await sendSticker(user, await selfPeer(user), one!.id)
    await applicationBackgroundWork.waitForIdle()
    await change({ oneofKind: "addFavorite", addFavorite: one!.id })
    await change({ oneofKind: "addFavorite", addFavorite: two!.id })
    await change({ oneofKind: "removeFavorite", removeFavorite: two!.id })
    expect(await kept()).toEqual([one!.id])
    await change({ oneofKind: "removeFavorite", removeFavorite: one!.id })
    expect((await change({ oneofKind: "removeFavorite", removeFavorite: one!.id })).recents.map((shown) => shown.id)).toEqual([one!.id])
    await change({ oneofKind: "clearRecents", clearRecents: {} })
    expect(await kept()).toEqual([])
  })
})

describe("sticker messages", () => {
  setupTestLifecycle()

  test("carry the sticker and a still for older clients", async () => {
    const user = await createUser("sender")
    const { stickers: [sticker] } = await importPack(user)
    const peerId = await selfPeer(user)
    const sent = sentMessage((await sendSticker(user, peerId, sticker!.id)).updates)
    const [stored] = await history(user, peerId)
    // Ids fill 63 bits, so both ways of reading a message must keep every digit.
    for (const message of [sent, stored!]) {
      expect(message.sticker).toEqual({ ...sticker!, keywords: [] })
      expect(message.isSticker).toBe(true)
      expect(message.media?.media.oneofKind).toBe("photo")
    }
    const [row] = await db.select().from(messages)
    expect([row!.mediaType, row!.stickerId]).toEqual(["photo", sticker!.id])
  })

  test("need a sticker that exists, or nothing is stored", async () => {
    const user = await createUser("sender")
    const peerId = await selfPeer(user)
    for (const stickerId of [0n, 5n]) {
      await expect(sendSticker(user, peerId, stickerId)).rejects.toThrow("This sticker isn't available.")
    }
    expect(await history(user, peerId)).toEqual([])
  })

  test("reach the other person live, and their notification shows the sticker's emoji", async () => {
    const [user, friend] = await Promise.all([createUser("sender"), createUser("friend")])
    const { stickers: [sticker] } = await importPack(user)
    await testUtils.createPrivateChat(user, friend)
    const push = spyOn(RealtimeUpdates, "pushToUser").mockResolvedValue(undefined)
    const notify = spyOn(Notifications, "prepareSendToUser").mockResolvedValue(undefined)
    try {
      await sendSticker(user, { type: { oneofKind: "user", user: { userId: BigInt(friend.id) } } }, sticker!.id)
      await applicationBackgroundWork.waitForIdle()
      const received = sentMessage(push.mock.calls.flatMap(([userId, updates]) => userId === friend.id ? updates : []))
      expect(received.sticker).toEqual({ ...sticker!, keywords: [] })
      expect(received.media?.media.oneofKind).toBe("photo")
      expect(notify.mock.calls.map(([input]) => [input.userId, input.payload])).toEqual([
        [friend.id, expect.objectContaining({ kind: "send_message", body: "🍒 Sticker" })],
      ])
    } finally {
      push.mockRestore()
      notify.mockRestore()
    }
  })

  test("can be forwarded from a direct chat after the pack is gone, without a header", async () => {
    const [maker, friend] = await Promise.all([createUser("maker"), createUser("friend")])
    await savePack({ randomId: 79n, title: "Fish", stickers: [fromDocument(await createDocument(maker.id))], rightsConfirmed: true }, callerOf(maker))
    await runStickerWorkerOnce(100, workerDeps())
    const { stickers: [sticker] } = await getStickerPack({ pack: { oneofKind: "packId", packId: 79n } }, callerOf(maker))
    const direct = await testUtils.createPrivateChat(maker, friend)
    const peerId: InputPeer = { type: { oneofKind: "chat", chat: { chatId: BigInt(direct!.id) } } }
    await sendSticker(maker, peerId, sticker!.id)
    await deletePack(79n, callerOf(maker))
    const [message] = await history(maker, peerId)
    await forwardMessages({ fromPeerId: peerId, toPeerId: peerId, messageIds: [message!.id] }, testUtils.functionContext({ userId: maker.id, sessionId: 1 }))
    expect((await history(friend, peerId)).map((copy) => copy.sticker?.id)).toEqual([sticker!.id, sticker!.id])
  })

  test("are not reported as failed when sent again after the pack is gone", async () => {
    const maker = await createUser("maker")
    await savePack({ randomId: 80n, title: "Fish", stickers: [fromDocument(await createDocument(maker.id))], rightsConfirmed: true }, callerOf(maker))
    await runStickerWorkerOnce(100, workerDeps())
    const { stickers: [sticker] } = await getStickerPack({ pack: { oneofKind: "packId", packId: 80n } }, callerOf(maker))
    const peerId = await selfPeer(maker)
    const { id } = sentMessage((await sendSticker(maker, peerId, sticker!.id, 5n)).updates)
    await deletePack(80n, callerOf(maker))

    const again = await sendSticker(maker, peerId, sticker!.id, 5n)
    expect(again.updates.map(({ update }) => update)).toEqual([
      { oneofKind: "updateMessageId", updateMessageId: { messageId: id, randomId: 5n } },
    ])
    await expect(sendSticker(maker, peerId, sticker!.id)).rejects.toThrow("isn't available")
    expect(await history(maker, peerId)).toHaveLength(1)
  })

  test("give their still to people in the chat until it is taken down", async () => {
    const [user, friend] = await Promise.all([createUser("owner"), createUser("friend")])
    const { pack, stickers: [sticker] } = await importPack(user)
    const direct = await testUtils.createPrivateChat(user, friend)
    const peerId: InputPeer = { type: { oneofKind: "chat", chat: { chatId: BigInt(direct!.id) } } }
    await sendSticker(user, peerId, sticker!.id)
    const [message] = await history(friend, peerId)
    const [still] = await db.select({ id: files.fileUniqueId }).from(stickers)
      .innerJoin(photoSizes, eq(photoSizes.photoId, stickers.photoId)).innerJoin(files, eq(files.id, photoSizes.fileId))
      .where(eq(stickers.id, sticker!.id))
    const read = () => resolveDownloadFile(still!.id, friend.id, { chatId: BigInt(direct!.id), messageId: message!.id })
    expect(await read()).toBeDefined()
    await takeDownPack(pack.id)
    expect(await read()).toBeUndefined()
  })

  test("give their file to anyone who has the sticker's id, and nothing else", async () => {
    const [user, stranger] = await Promise.all([createUser("owner"), createUser("stranger")])
    const { stickers: [sticker] } = await importPack(user)
    const location = { stickerId: sticker!.id, still: false }
    const file = await resolveDownloadFile("", stranger.id, undefined, undefined, location)
    expect(file!.fileSize).toBe(9)
    const still = await resolveDownloadFile("", stranger.id, undefined, undefined, { ...location, still: true })
    expect(still!.fileSize).toBe(3)
    expect(await resolveDownloadFile(file!.fileUniqueId, stranger.id)).toBeUndefined()
    expect(await resolveDownloadFile("another", stranger.id, undefined, undefined, location)).toBeUndefined()
    expect(await resolveDownloadFile("", stranger.id, { chatId: 1n, messageId: 1n }, undefined, location)).toBeUndefined()
  })
})

describe("reports", () => {
  setupTestLifecycle()

  test("are kept one by one, up to five from a person", async () => {
    const user = await createUser("reporter")
    const { pack } = await importPack(user)
    const report = (reason: string) => reportPack({ packId: pack.id, reason }, callerOf(user))
    await report("Not theirs")
    await report("Not theirs")
    await report("Rude too")
    await report("Rude too")
    const reasons = async () => (await db.select().from(stickerReports).orderBy(asc(stickerReports.id))).map((row) => row.reason)
    expect(await reasons()).toEqual(["Not theirs", "Rude too"])
    for (const bad of [" ", "x".repeat(1001), "inline-content: x"]) await expect(report(bad)).rejects.toThrow("Say what")
    for (const letter of "xyz") await report(letter.repeat(1000))
    await expect(report("One more")).rejects.toThrow("several times")
    await report("Rude too")
    expect(await reasons()).toHaveLength(5)
    // Someone else still can.
    await reportPack({ packId: pack.id, reason: "One more" }, callerOf(await createUser("another")))
    expect(await reasons()).toHaveLength(6)
  })

  test("are taken for a pack its creator deleted, until it is taken down", async () => {
    const [maker, user] = await Promise.all([createUser("maker"), createUser("reporter")])
    const pack = await makePack(maker)
    await deletePack(pack.id, callerOf(maker))
    await reportPack({ packId: pack.id, reason: "Not theirs" }, callerOf(user))
    await takeDownPack(pack.id)
    await expect(reportPack({ packId: pack.id, reason: "Again" }, callerOf(user))).rejects.toThrow("isn't available")
    expect(await db.select({ packId: stickerReports.packId, userId: stickerReports.userId }).from(stickerReports))
      .toEqual([{ packId: pack.id, userId: user.id }])
  })
})

describe("the words of packs, stickers and reports", () => {
  setupTestLifecycle()
  const original = process.env["CONTENT_ENCRYPTION_WRITES"]
  afterEach(() => {
    if (original === undefined) delete process.env["CONTENT_ENCRYPTION_WRITES"]
    else process.env["CONTENT_ENCRYPTION_WRITES"] = original
  })
  const stored = async () => {
    const [packs, items, reports] = [
      await db.execute(sql`select title from sticker_packs`),
      await db.execute(sql`select emojis, keywords from stickers`),
      await db.execute(sql`select reason from sticker_reports`),
    ]
    return [...packs, ...items, ...reports].flatMap((row) => Object.values(row)) as string[]
  }
  const useStickers = async () => {
    const user = await createUser("owner")
    const mine = await makePack(user)
    await reportPack({ packId: mine.id, reason: "Not theirs" }, callerOf(user))
    await importPack(user)
    // Read from Telegram again, with another emoji and one more sticker.
    await db.update(stickerPacks).set({ refreshedAt: new Date(0) })
    const { stickers: shown } = await importPack(user, setOf(["a", "🍓"], ["c", "😎"]))
    expect(shown.map((sticker) => sticker.emojis)).toEqual([["🍓"], ["😎"]])
    const peerId = await selfPeer(user)
    await sendSticker(user, peerId, shown[0]!.id)
    return { user, mine, peerId }
  }
  const expectReadable = async ({ user, mine, peerId }: Awaited<ReturnType<typeof useStickers>>) => {
    expect((await history(user, peerId))[0]!.sticker!.emojis).toEqual(["🍓"])
    expect((await loadLibrary(user.id)).packs.map((pack) => pack.title).sort()).toEqual(["Fish", "Hot Cherry"])
    const { stickers: [fish] } = await getStickerPack({ pack: { oneofKind: "packId", packId: mine.id } }, callerOf(user))
    expect([fish!.emojis, fish!.keywords]).toEqual([["🐟"], ["fish"]])
    expect((await db.select().from(stickerReports))[0]!.reason).toBe("Not theirs")
  }

  test("are stored encrypted when content is", async () => {
    process.env["CONTENT_ENCRYPTION_WRITES"] = "true"
    const used = await useStickers()
    const values = await stored()
    expect(values).toHaveLength(2 + 4 * 2 + 1)
    expect(values.every((value) => value.startsWith("inline-content:v1:"))).toBe(true)
    await expectReadable(used)
  })

  test("are encrypted later by the backfill", async () => {
    process.env["CONTENT_ENCRYPTION_WRITES"] = "false"
    const used = await useStickers()
    expect((await stored()).some((value) => value.startsWith("inline-content:"))).toBe(false)
    process.env["CONTENT_ENCRYPTION_WRITES"] = "true"
    for (const name of ["sticker_packs", "stickers", "sticker_reports"]) {
      const table = contentTables.find((table) => table.name === name)!
      await backfillContentBatch({ table, apply: true })
      expect((await remainingPlaintext())[name]).toBe(0)
    }
    expect((await stored()).every((value) => value.startsWith("inline-content:v1:"))).toBe(true)
    await expectReadable(used)
  })

  test("can't be ones that look encrypted already", async () => {
    const user = await createUser("owner")
    const document = await createDocument(user.id)
    const fish = { randomId: newRandomId(), title: "inline-content: hi", stickers: [fromDocument(document)], rightsConfirmed: true }
    await expect(savePack(fish, callerOf(user))).rejects.toThrow("name")
    const { pack } = await importPack(user, { ...setOf(["a", "🍒"]), title: "inline-content: hi" })
    expect(pack.title).toBe("HotCherry")
    await savePack({ ...fish, title: "Fish", stickers: [{ ...fromDocument(document), keywords: ["inline-content: hi"] }] }, callerOf(user))
    expect((await loadLibrary(user.id)).packs).toHaveLength(2)
  })
})
