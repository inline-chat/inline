import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import {
  InputMedia, InputMediaRemoteVideo, MessageEntity_Type, UpdateSavedGifsInput, type InputPeer, type Message, type Update,
} from "@inline-chat/protocol/core"
import { eq } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db } from "@in/server/db"
import { files, gifs, libraryGifs, messages, photoSizes, photos, savedGifs, users, videos, type DbUser } from "@in/server/db/schema"
import { editMessage } from "@in/server/functions/messages.editMessage"
import { forwardMessages } from "@in/server/functions/messages.forwardMessages"
import { getChatHistory } from "@in/server/functions/messages.getChatHistory"
import { translateMessages } from "@in/server/functions/translateMessages"
import { encrypt } from "@in/server/modules/encryption/encryption"
import { resolveDownloadFile } from "@in/server/modules/files/downloadAccess"
import { TranslationModule } from "@in/server/modules/translation2/translation"
import { getGifSearchConfigHandler, getSavedGifsHandler } from "@in/server/realtime/handlers/gifs"
import { sendMessage } from "@in/server/realtime/handlers/messages.sendMessage"
import type { HandlerContext } from "@in/server/realtime/types"
import { isGifFile, loadSavedGifs, MAX_SAVED_GIFS } from "./gifsModel"
import { LIBRARY_PAGE, searchLibrary, updateLibrary } from "./library"
import { updateSavedGifs } from "./saved"

const createUser = (label: string) => testUtils.createUser(`${label}-${crypto.randomUUID()}@example.com`)
const createStaff = async () => {
  const user = await testUtils.createUser(`staff-${crypto.randomUUID()}@inline.chat`)
  await db.update(users).set({ emailVerified: true }).where(eq(users.id, user.id))
  return user
}
const callerOf = (user: DbUser) => ({ userId: user.id, sessionId: 1 })
const contextOf = (user: DbUser) => ({ userId: user.id, sessionId: 1 }) as HandlerContext
const functionContextOf = (user: DbUser) => testUtils.functionContext({ userId: user.id, sessionId: 1 })

const createFile = async (userId: number, fileType: "photo" | "video") => {
  const [file] = await db.insert(files).values({ fileUniqueId: `f_${crypto.randomUUID()}`, userId, fileType, fileSize: 9 }).returning()
  return file!
}
const createVideo = async (userId: number, facts: { isAnimated?: boolean; hasAudio?: boolean | null } = {}) => {
  const [file, stillFile] = await Promise.all([createFile(userId, "video"), createFile(userId, "photo")])
  const [photo] = await db.insert(photos).values({ format: "jpeg", width: 10, height: 10 }).returning()
  await db.insert(photoSizes).values({ fileId: stillFile.id, photoId: photo!.id, size: "f", width: 10, height: 10 })
  const [video] = await db.insert(videos).values({
    fileId: file.id, photoId: BigInt(photo!.id), width: 100, height: 50, duration: 2, isAnimated: true, hasAudio: false, ...facts,
  }).returning()
  return { id: BigInt(video!.id), file, stillFile }
}

const dmOf = async (a: DbUser, b: DbUser): Promise<InputPeer> => {
  const chat = await testUtils.createPrivateChat(a, b)
  return { type: { oneofKind: "chat", chat: { chatId: BigInt(chat!.id) } } }
}
const send = (user: DbUser, peerId: InputPeer, media: InputMedia["media"], message?: string) => sendMessage({
  peerId, message, randomId: BigInt(Math.floor(Math.random() * 2 ** 50)), media: InputMedia.create({ media }),
}, contextOf(user)).then(({ updates }) => messageIn(updates))
const messageIn = (updates: Update[]): Message =>
  updates.flatMap((update) => update.update.oneofKind === "newMessage" ? [update.update.newMessage.message!] : [])[0]!
const history = async (user: DbUser, peerId: InputPeer) =>
  (await getChatHistory({ peerId }, functionContextOf(user))).messages
const videoIn = (message: Message | undefined) =>
  message?.media?.media.oneofKind === "video" ? message.media.media.video.video : undefined

const change = (user: DbUser, value: UpdateSavedGifsInput["change"]) => updateSavedGifs({ change: value }, callerOf(user))
const saved = async (user: DbUser) => (await loadSavedGifs(user.id))!.gifs
const savedVideos = async (user: DbUser) => (await saved(user)).map((gif) => gif.video!.id)
/** Sent GIFs are kept after the message is out. */
const eventually = async (check: () => Promise<void>) => {
  for (let tries = 0; ; tries++) {
    try { return await check() } catch (error) { if (tries === 40) throw error }
    await Bun.sleep(25)
  }
}

beforeAll(() => { process.env["GIFS_ENABLED"] = "true" })
afterAll(() => { delete process.env["GIFS_ENABLED"] })

describe("a server with GIFs off", () => {
  setupTestLifecycle()

  test("refuses new GIFs, and still shows, forwards and removes the ones it has", async () => {
    const [user, staff] = await Promise.all([createUser("early"), createStaff()])
    const peerId = await dmOf(user, staff)
    const [video, other] = await Promise.all([createVideo(user.id), createVideo(user.id)])
    const { gifs: [gif] } = await change(user, { oneofKind: "addUpload", addUpload: { videoId: video.id } })
    const gifId = gif!.id
    const message = await send(user, peerId, { oneofKind: "gif", gif: { gifId } })
    process.env["GIFS_ENABLED"] = ""
    try {
      const off = "aren't available yet"
      await expect(change(user, { oneofKind: "addUpload", addUpload: { videoId: other.id } })).rejects.toThrow(off)
      await expect(change(user, { oneofKind: "addMessage", addMessage: { chatId: message.chatId, messageId: message.id } })).rejects.toThrow(off)
      await expect(change(user, { oneofKind: "addGif", addGif: gifId })).rejects.toThrow(off)
      await expect(updateLibrary({ change: { oneofKind: "put", put: { gifId, title: "Cat", keywords: [] } } }, staff.id)).rejects.toThrow(off)
      await expect(send(user, peerId, { oneofKind: "gif", gif: { gifId } })).rejects.toThrow("This GIF isn't available.")
      await forwardMessages({ fromPeerId: peerId, toPeerId: peerId, messageIds: [message.id] }, functionContextOf(user))
      expect((await history(user, peerId)).map((shown) => videoIn(shown)?.id)).toEqual([video.id, video.id])
      expect((await change(user, { oneofKind: "remove", remove: gifId })).gifs).toEqual([])
    } finally {
      process.env["GIFS_ENABLED"] = "true"
    }
  })
})

describe("saved GIFs", () => {
  setupTestLifecycle()

  test("hold what a user sent from the picker, last sent first", async () => {
    const [user, other] = await Promise.all([createUser("sender"), createUser("reader")])
    const peerId = await dmOf(user, other)
    const [first, second, upload] = await Promise.all([createVideo(user.id), createVideo(user.id), createVideo(user.id)])
    await change(user, { oneofKind: "addUpload", addUpload: { videoId: first.id } })
    await change(user, { oneofKind: "addUpload", addUpload: { videoId: second.id } })
    // One sent like any other video isn't kept.
    await send(user, peerId, { oneofKind: "video", video: { videoId: upload.id } })

    const [, gif] = await saved(user)
    const message = await send(user, peerId, { oneofKind: "gif", gif: { gifId: gif!.id } })
    expect(videoIn(message)?.id).toBe(first.id)
    await eventually(async () => expect(await savedVideos(user)).toEqual([first.id, second.id]))
    expect(await savedVideos(other)).toEqual([])
  })

  test("take a GIF from a message only for people who can read it", async () => {
    const [sender, reader, stranger] = await Promise.all([createUser("a"), createUser("b"), createUser("c")])
    const peerId = await dmOf(sender, reader)
    const [video, clip] = await Promise.all([createVideo(sender.id), createVideo(sender.id, { isAnimated: false })])
    const message = await send(sender, peerId, { oneofKind: "video", video: { videoId: video.id } })
    const plain = await send(sender, peerId, { oneofKind: "video", video: { videoId: clip.id } })
    const from = ({ chatId, id }: Message) => ({ oneofKind: "addMessage" as const, addMessage: { chatId, messageId: id } })

    await expect(change(stranger, from(message))).rejects.toThrow()
    await expect(change(reader, from(plain))).rejects.toThrow("This GIF isn't available.")
    const result = await change(reader, from(message))
    expect(result.gifs.map((gif) => gif.video!.id)).toEqual([video.id])
    // Everyone has the same GIF.
    expect((await change(sender, from(message))).gifs[0]!.id).toBe(result.gifs[0]!.id)
    expect(await db.select().from(gifs)).toHaveLength(1)

    // Its receiver can send it on, though someone else uploaded it.
    const again = await send(reader, peerId, { oneofKind: "gif", gif: { gifId: result.gifs[0]!.id } })
    expect(videoIn(again)?.id).toBe(video.id)
    await expect(send(reader, peerId, { oneofKind: "video", video: { videoId: video.id } })).rejects.toThrow()
    for (const gifId of [0n, 5n]) {
      await expect(send(reader, peerId, { oneofKind: "gif", gif: { gifId } })).rejects.toThrow("This GIF isn't available.")
    }
  })

  test("take a user's own upload and no one else's", async () => {
    const [user, other] = await Promise.all([createUser("own"), createUser("other")])
    const [mine, theirs, loud] = await Promise.all([
      createVideo(user.id), createVideo(other.id), createVideo(user.id, { hasAudio: true }),
    ])
    const upload = (id: bigint) => change(user, { oneofKind: "addUpload", addUpload: { videoId: id } })
    expect((await upload(mine.id)).gifs).toHaveLength(1)
    for (const id of [theirs.id, loud.id, 0n, 2n ** 62n]) await expect(upload(id)).rejects.toThrow("This GIF isn't available.")
    expect(await savedVideos(user)).toEqual([mine.id])
  })

  test("say nothing when the client has them, and change their hash when they change", async () => {
    const user = await createUser("hash")
    const [one, two] = await Promise.all([createVideo(user.id), createVideo(user.id)])
    await change(user, { oneofKind: "addUpload", addUpload: { videoId: one.id } })
    const both = await change(user, { oneofKind: "addUpload", addUpload: { videoId: two.id } })
    expect((await getSavedGifsHandler({ hash: both.hash }, contextOf(user))).saved).toBeUndefined()
    expect((await getSavedGifsHandler({}, contextOf(user))).saved!.hash).toBe(both.hash)

    const swapped = await change(user, { oneofKind: "addGif", addGif: both.gifs[1]!.id })
    expect(swapped.gifs.map((gif) => gif.id)).toEqual([both.gifs[1]!.id, both.gifs[0]!.id])
    expect(swapped.hash).not.toBe(both.hash)
    const removed = await change(user, { oneofKind: "remove", remove: swapped.gifs[0]!.id })
    expect(removed.gifs.map((gif) => gif.id)).toEqual([swapped.gifs[1]!.id])
  })

  test("come without file addresses, and change their hash with a library GIF's words", async () => {
    const staff = await createStaff()
    const video = await createVideo(staff.id)
    const path = encrypt("files/gif.mp4")
    await db.update(files).set({ pathEncrypted: path.encrypted, pathIv: path.iv, pathTag: path.authTag })
    const { gifs: [gif] } = await change(staff, { oneofKind: "addUpload", addUpload: { videoId: video.id } })
    expect(gif!.video!.cdnUrl).toBeUndefined()
    expect(gif!.video!.photo!.sizes.map((size) => size.cdnUrl)).toEqual([undefined])

    const put = (keywords: string[]) =>
      updateLibrary({ change: { oneofKind: "put", put: { gifId: gif!.id, title: "Wave", keywords } } }, staff.id)
    await put(["hello"])
    const before = (await loadSavedGifs(staff.id))!
    await put(["hello", "goodbye"])
    const after = (await loadSavedGifs(staff.id, before.hash))!
    expect(after.gifs[0]!.keywords).toEqual(["hello", "goodbye"])
  })

  test("know their files", async () => {
    const user = await createUser("files")
    const [gif, clip] = await Promise.all([createVideo(user.id), createVideo(user.id, { isAnimated: false })])
    await change(user, { oneofKind: "addUpload", addUpload: { videoId: gif.id } })
    expect(await Promise.all([gif.file, gif.stillFile, clip.file, clip.stillFile].map((file) => isGifFile(file.id))))
      .toEqual([true, true, false, false])
  })

  test("drop the oldest when full", async () => {
    const user = await createUser("full")
    const [file] = [await createFile(user.id, "video")]
    const rows = await db.insert(videos).values(
      Array.from({ length: MAX_SAVED_GIFS }, () => ({ fileId: file.id, isAnimated: true, hasAudio: false })),
    ).returning()
    await db.insert(gifs).values(rows.map((row, index) => ({ id: BigInt(index + 1), videoId: row.id })))
    await db.insert(savedGifs).values(rows.map((_, index) => ({
      userId: user.id, gifId: BigInt(index + 1), usedAt: new Date(1_000_000 + index),
    })))
    const added = await createVideo(user.id)
    const after = await change(user, { oneofKind: "addUpload", addUpload: { videoId: added.id } })
    expect(after.gifs).toHaveLength(MAX_SAVED_GIFS)
    expect(after.gifs[0]!.video!.id).toBe(added.id)
    expect(after.gifs.some((gif) => gif.id === 1n)).toBe(false)
    expect(after.gifs.at(-1)!.id).toBe(2n)
  })

  test("stay the same GIF when forwarded, and forwards aren't kept", async () => {
    const [sender, reader] = await Promise.all([createUser("from"), createUser("forwarder")])
    const [peerId, selfPeer] = await Promise.all([dmOf(sender, reader), dmOf(reader, reader)])
    const video = await createVideo(sender.id)
    await change(sender, { oneofKind: "addUpload", addUpload: { videoId: video.id } })
    const message = await send(sender, peerId, { oneofKind: "video", video: { videoId: video.id } })
    await forwardMessages({ fromPeerId: peerId, messageIds: [message.id], toPeerId: selfPeer, shareForwardHeader: true }, functionContextOf(reader))
    const [forwarded] = await history(reader, selfPeer)
    expect(videoIn(forwarded)?.id).toBe(video.id)
    expect(await savedVideos(reader)).toEqual([])
    // It can be downloaded from the new message.
    const at = { chatId: forwarded!.chatId, messageId: forwarded!.id }
    expect((await resolveDownloadFile(video.file.fileUniqueId, reader.id, at))?.id).toBe(video.file.id)
  })

  test("leave the forward of a silent video nobody saved as it was: a copy its new sender can send by ID", async () => {
    const [sender, reader] = await Promise.all([createUser("from"), createUser("forwarder")])
    const [peerId, selfPeer] = await Promise.all([dmOf(sender, reader), dmOf(reader, reader)])
    const video = await createVideo(sender.id)
    const message = await send(sender, peerId, { oneofKind: "video", video: { videoId: video.id } })
    await forwardMessages({ fromPeerId: peerId, messageIds: [message.id], toPeerId: selfPeer, shareForwardHeader: true }, functionContextOf(reader))
    const copy = videoIn((await history(reader, selfPeer))[0])!
    expect(copy.id).not.toBe(video.id)
    const again = await send(reader, selfPeer, { oneofKind: "video", video: { videoId: copy.id } })
    expect(videoIn(again)?.id).toBe(copy.id)
  })

  test("load their files by ID, and only their own", async () => {
    const [user, reader] = await Promise.all([createUser("files"), createUser("loader")])
    const [video, other] = await Promise.all([createVideo(user.id), createVideo(user.id)])
    const { gifs: [gif] } = await change(user, { oneofKind: "addUpload", addUpload: { videoId: video.id } })
    const load = (fileUniqueId: string, gifId = gif!.id) =>
      resolveDownloadFile(fileUniqueId, reader.id, undefined, undefined, undefined, { gifId }).then((file) => file?.id)
    expect(await load("")).toBe(video.file.id)
    expect(await load(video.file.fileUniqueId)).toBe(video.file.id)
    expect(await load(video.stillFile.fileUniqueId)).toBe(video.stillFile.id)
    expect(await load(other.file.fileUniqueId)).toBeUndefined()
    expect(await load("", 7n)).toBeUndefined()
  })
})

describe("the Inline library", () => {
  setupTestLifecycle()

  const publish = async (staff: DbUser, title: string, keywords: string[] = []) => {
    const video = await createVideo(staff.id)
    const { gifs: [gif] } = await change(staff, { oneofKind: "addUpload", addUpload: { videoId: video.id } })
    await updateLibrary({ change: { oneofKind: "put", put: { gifId: gif!.id, title, keywords } } }, staff.id)
    return gif!.id
  }
  const find = async (query: string) => (await searchLibrary({ query })).gifs.map((gif) => gif.title)

  test("is found by the start of every word, in any order", async () => {
    const staff = await createStaff()
    await publish(staff, "Café cat", ["Happy dance", "100%"])
    await publish(staff, "Dog waves hello")
    expect(await find("")).toEqual(["Dog waves hello", "Café cat"])
    expect(await find("CAFE")).toEqual(["Café cat"])
    expect(await find("dan hap")).toEqual(["Café cat"])
    expect(await find("ance")).toEqual([])
    expect(await find("dog cat")).toEqual([])
    expect(await find("%")).toEqual([])
    expect(await find("👋")).toEqual([])
  })

  test("comes in pages", async () => {
    const staff = await createStaff()
    const file = await createFile(staff.id, "video")
    const rows = await db.insert(videos).values(Array.from({ length: LIBRARY_PAGE + 1 }, () => ({ fileId: file.id, isAnimated: true }))).returning()
    await db.insert(gifs).values(rows.map((row, index) => ({ id: BigInt(index + 1), videoId: row.id })))
    await db.insert(libraryGifs).values(rows.map((_, index) => ({
      gifId: BigInt(index + 1), title: "x", searchText: " x", addedBy: staff.id, publishedAt: new Date(1_000 + index),
    })))
    // One that waits for review isn't found.
    await db.update(libraryGifs).set({ publishedAt: null }).where(eq(libraryGifs.gifId, 1n))
    expect((await searchLibrary({ query: "" })).nextCursor).toBeUndefined()
    // Two published at the same moment, on either side of the page's end.
    await db.update(libraryGifs).set({ publishedAt: new Date(1_001) }).where(eq(libraryGifs.gifId, 1n))
    const first = await searchLibrary({ query: "" })
    expect([first.gifs.length, first.gifs.at(-1)!.id]).toEqual([LIBRARY_PAGE, 2n])
    const next = () => searchLibrary({ query: "x", cursor: first.nextCursor })
    expect([(await next()).gifs.map((gif) => gif.id), (await next()).nextCursor]).toEqual([[1n], undefined])
    // One removed from the page someone has doesn't make them miss the next.
    await updateLibrary({ change: { oneofKind: "remove", remove: 9n } }, staff.id)
    expect((await next()).gifs.map((gif) => gif.id)).toEqual([1n])
    await updateLibrary({ change: { oneofKind: "remove", remove: 2n } }, staff.id)
    expect((await next()).gifs.map((gif) => gif.id)).toEqual([1n])
  })

  test("continues after GIFs with the largest IDs, and refuses made up cursors", async () => {
    expect(await searchLibrary({ query: "", cursor: `1000.${2n ** 63n - 1n}` })).toEqual({ gifs: [], nextCursor: undefined })
    for (const cursor of ["", "30", "1000.0", `1000.${2n ** 63n}`, "1000.5 or true", "99999999999999.5", "-1.5"]) {
      await expect(searchLibrary({ query: "", cursor })).rejects.toThrow()
    }
  })

  test("is changed by Inline's team only", async () => {
    const [staff, user, unverified] = await Promise.all([
      createStaff(), createUser("user"), testUtils.createUser(`fake-${crypto.randomUUID()}@inline.chat`),
    ])
    await db.update(users).set({ emailVerified: false }).where(eq(users.id, unverified.id))
    const gifId = await publish(staff, "Wave", ["hi", "hi", " "])
    const put = (title: string) => ({ change: { oneofKind: "put" as const, put: { gifId, title, keywords: [] } } })
    for (const { id } of [user, unverified]) await expect(updateLibrary(put("Mine"), id)).rejects.toThrow("Inline's team")
    await expect(updateLibrary(put(" "), staff.id)).rejects.toThrow()
    const { gifs: [gif] } = await searchLibrary({ query: "hi" })
    expect(gif).toMatchObject({ id: gifId, title: "Wave", keywords: ["hi"] })

    await updateLibrary(put("Hello"), staff.id)
    expect(await find("hi")).toEqual([])
    expect(await find("hello")).toEqual(["Hello"])
    await updateLibrary({ change: { oneofKind: "remove", remove: gifId } }, staff.id)
    expect(await find("")).toEqual([])
    // People keep it.
    expect((await saved(staff)).map(({ id, title }) => [id, title])).toEqual([[gifId, undefined]])
  })

  test("comes with what search needs to know", async () => {
    const [staff, user] = await Promise.all([createStaff(), createUser("config")])
    const before = process.env["KLIPY_APP_KEY"]
    try {
      delete process.env["KLIPY_APP_KEY"]
      expect(await getGifSearchConfigHandler({}, contextOf(staff))).toEqual({ klipyAppKey: undefined, canEditLibrary: true })
      process.env["KLIPY_APP_KEY"] = "test-key"
      // Off until someone turns it on.
      expect((await getGifSearchConfigHandler({}, contextOf(user))).klipyAppKey).toBeUndefined()
      process.env["INLINE_CONFIG_GIFS_KLIPY"] = "on"
      expect(await getGifSearchConfigHandler({}, contextOf(user))).toEqual({ klipyAppKey: "test-key", canEditLibrary: false })
    } finally {
      delete process.env["INLINE_CONFIG_GIFS_KLIPY"]
      if (before === undefined) delete process.env["KLIPY_APP_KEY"]
      else process.env["KLIPY_APP_KEY"] = before
    }
  })
})

describe("remote videos", () => {
  setupTestLifecycle()
  beforeEach(() => { process.env["INLINE_CONFIG_GIFS_KLIPY"] = "on" })
  afterEach(() => { delete process.env["INLINE_CONFIG_GIFS_KLIPY"] })

  const page = "https://klipy.com/gifs/cat-hello"
  const cat = InputMediaRemoteVideo.create({
    url: "https://static.klipy.com/ii/abc/cat.mp4", w: 320, h: 200, isAnimated: true,
    stillUrl: "https://static1.klipy.com/ii/abc/cat.jpg", title: " Cat says hello ", providerId: "cat-hello",
  })
  const sendRemote = (user: DbUser, peerId: InputPeer, remoteVideo: InputMediaRemoteVideo, text?: string) =>
    send(user, peerId, { oneofKind: "remoteVideo", remoteVideo }, text)

  test("reach every reader, with their link as the text", async () => {
    const [sender, reader] = await Promise.all([createUser("remote"), createUser("receiver")])
    const peerId = await dmOf(sender, reader)
    const sent = await sendRemote(sender, peerId, cat)
    const [received] = await history(reader, peerId)
    for (const message of [sent, received!]) {
      expect(message.remoteVideo).toEqual({ ...cat, provider: "klipy", pageUrl: page, title: "Cat says hello" })
      expect([message.media, message.message, message.hasLink ?? false]).toEqual([undefined, page, false])
      expect(message.entities?.entities).toMatchObject([{ type: 2, offset: 0n, length: BigInt(page.length) }])
    }
    // Only the link stands in: the message itself has no text, and what it shows is encrypted.
    const [row] = await db.execute<{ text_encrypted: unknown; raw: string }>(
      "select text_encrypted, encode(remote_video, 'escape') as raw from messages",
    )
    expect(row!.text_encrypted).toBeNull()
    expect(row!.raw).not.toContain("klipy")
    // No copy of it, and nothing kept for the sender.
    expect(await db.select().from(videos)).toEqual([])
    expect(await saved(sender)).toEqual([])
    // An older app that asks to translate the link gets nothing to show in its place.
    const provider = spyOn(TranslationModule, "translateMessages").mockResolvedValue([])
    const translated = await translateMessages({ peerId, messageIds: [Number(sent.id)], language: "fr" }, functionContextOf(reader))
    expect([translated.translations, provider.mock.calls.length]).toEqual([[], 0])
    provider.mockRestore()
  })

  test("keep their caption before the link, through edits and forwards", async () => {
    const [sender, reader] = await Promise.all([createUser("caption"), createUser("reader")])
    const [peerId, selfPeer] = await Promise.all([dmOf(sender, reader), dmOf(reader, reader)])
    const sent = await sendRemote(sender, peerId, cat, "hello")
    expect([sent.message, sent.remoteVideo?.url]).toEqual([`hello\n${page}`, cat.url])

    // An older app edits the text it was shown, link and all.
    const edit = async (text: string, bold?: [number, number]) => {
      const entities = bold && {
        entities: [bold, [text.length - page.length, page.length]].map(([offset, length], index) => ({
          type: index === 0 ? MessageEntity_Type.BOLD : MessageEntity_Type.URL,
          offset: BigInt(offset!), length: BigInt(length!), entity: { oneofKind: undefined },
        })),
      }
      await editMessage({ peer: peerId, messageId: sent.id, text, entities }, functionContextOf(sender))
      return (await history(reader, peerId))[0]!
    }
    const link = { type: MessageEntity_Type.URL, length: BigInt(page.length) }
    const bold = await edit(`hey ${page}`, [0, 3])
    expect(bold.message).toBe(`hey\n${page}`)
    expect(bold.entities?.entities).toMatchObject([{ type: MessageEntity_Type.BOLD, offset: 0n, length: 3n }, { ...link, offset: 4n }])
    // Bold over all of it, and words after the link.
    const all = await edit(`hey\n${page}`, [0, 4 + page.length])
    expect(all.entities?.entities).toMatchObject([{ type: MessageEntity_Type.BOLD, offset: 0n, length: 3n }, { ...link, offset: 4n }])
    const after = await edit(`${page} so good`, [page.length + 1, 2])
    expect(after.message).toBe(`so good\n${page}`)
    expect(after.entities?.entities[0]).toMatchObject({ type: MessageEntity_Type.BOLD, offset: 0n, length: 2n })
    expect((await edit(`${page}-2`)).message).toBe(`${page}-2\n${page}`)
    // Blocks would be shown in place of the text, and hide the link.
    await editMessage({ peer: peerId, messageId: sent.id, text: "# Hey\n\n- one", parseMarkdown: true }, functionContextOf(sender))
    const [blocks] = await db.select({ blocks: messages.blockContentId }).from(messages)
    const [rich] = await history(reader, peerId)
    expect([blocks!.blocks === null, rich!.blockContent, rich!.message?.endsWith(`\n${page}`)]).toEqual([false, undefined, true])
    expect((await edit(page)).message).toBe(page)
    expect((await edit("hi there")).message).toBe(`hi there\n${page}`)

    process.env["INLINE_CONFIG_GIFS_KLIPY"] = "off"
    await forwardMessages({ fromPeerId: peerId, messageIds: [sent.id], toPeerId: selfPeer, shareForwardHeader: true }, functionContextOf(reader))
    const [forwarded] = await history(reader, selfPeer)
    expect([forwarded!.message, forwarded!.remoteVideo?.providerId]).toEqual([`hi there\n${page}`, "cat-hello"])
    await expect(sendRemote(sender, peerId, cat)).rejects.toThrow("this site")
  })

  test("come only from sites Inline chose", async () => {
    const user = await createUser("sites")
    const peerId = await dmOf(user, user)
    const bad: Partial<InputMediaRemoteVideo>[] = [
      { url: "https://example.com/cat.mp4" },
      { url: "http://static.klipy.com/cat.mp4" },
      { url: "https://static.klipy.com.example.com/cat.mp4" },
      { url: "https://static.klipy.com@example.com/cat.mp4" },
      { url: "https://user@static.klipy.com/cat.mp4" },
      { url: "https://static.klipy.com:8443/cat.mp4" },
      { url: "https://static.klipy.com/cat.gif" },
      { url: "https://klipy.com/cat.mp4" },
      { url: "" },
      { stillUrl: "https://example.com/still.jpg" },
      { w: 0 }, { h: 100_000 }, { duration: -1 },
      // An ID becomes part of KLIPY's addresses.
      { providerId: undefined }, { providerId: "" }, { providerId: "x".repeat(201) }, { providerId: "../../report/cat" },
      { providerId: "cat?x=1" }, { providerId: "cat%2F" }, { providerId: "cat\n" },
    ]
    for (const change of bad) await expect(sendRemote(user, peerId, { ...cat, ...change })).rejects.toThrow()
    await expect(sendRemote(user, peerId, InputMediaRemoteVideo.create())).rejects.toThrow()
    expect(await db.select().from(messages)).toEqual([])
  })

  test("leave a note of where a copy came from, and are listed once", async () => {
    const [user, other, staff] = await Promise.all([createUser("copies"), createUser("also copies"), createStaff()])
    const copy = async (owner: DbUser, copiedFrom?: InputMediaRemoteVideo) => {
      const video = await createVideo(owner.id)
      return change(owner, { oneofKind: "addUpload", addUpload: { videoId: video.id, copiedFrom } })
    }
    const first = (await copy(user, cat)).gifs[0]!
    await copy(user)
    // The same one again, from another device: the copy they have goes to the top.
    expect((await copy(user, cat)).gifs.map((gif) => gif.id)).toEqual([first.id, expect.anything()])
    expect((await copy(user, { ...cat, providerId: "another-cat" })).gifs).toHaveLength(3)
    // Another person's copy is their own.
    expect((await copy(other, cat)).gifs[0]!.id).not.toBe(first.id)

    const rows = await db.select().from(gifs)
    expect(rows.filter((row) => row.provider === "klipy" && row.providerId === "cat-hello")).toHaveLength(3)
    expect(rows.filter((row) => row.provider === null && row.providerId === null)).toHaveLength(1)
    // Which one it is can't be read in the database.
    const [raw] = await db.execute<{ ids: string }>("select string_agg(provider_id, ',') as ids from gifs")
    expect(raw!.ids).not.toContain("cat")

    const { gifs: [copied] } = await copy(staff, cat)
    const publish = updateLibrary({ change: { oneofKind: "put", put: { gifId: copied!.id, title: "Cat", keywords: [] } } }, staff.id)
    await expect(publish).rejects.toThrow("another site")
    await expect(copy(user, { ...cat, url: "https://example.com/cat.mp4" })).rejects.toThrow("this site")
    await expect(copy(user, { ...cat, providerId: undefined })).rejects.toThrow()
    process.env["INLINE_CONFIG_GIFS_KLIPY"] = "off"
    await expect(copy(user, cat)).rejects.toThrow("this site")
  })
})
