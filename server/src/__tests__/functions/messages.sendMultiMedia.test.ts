import { describe, expect, test } from "bun:test"
import { asc, eq } from "drizzle-orm"
import { RpcError_Code, type InputMultiMediaItem, type InputPeer, type SendMultiMediaInput, type Update } from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "../setup"
import { db } from "@in/server/db"
import { files, messages, photoSizes, photos, voices, type DbUser } from "@in/server/db/schema"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { sendMultiMedia } from "@in/server/realtime/handlers/messages.sendMultiMedia"
import { RealtimeRpcError } from "@in/server/realtime/errors"

const createUser = (label: string) => testUtils.createUser(`${label}-${crypto.randomUUID()}@example.com`)
const contextFor = (user: DbUser) => testUtils.functionContext({ userId: user.id, sessionId: 1 })
const handlerContext = (user: DbUser) => ({
  userId: user.id,
  sessionId: 1,
  connectionId: "multi-media",
  sendRaw: () => {},
  sendRpcReply: () => {},
})
let nextRandomId = BigInt(Date.now()) * 1000n
const randomId = () => nextRandomId++

const createPhoto = async (userId: number) => {
  const [file] = await db
    .insert(files)
    .values({ fileUniqueId: `photo-${crypto.randomUUID()}`, userId, fileType: "photo", fileSize: 128 })
    .returning()
  const [photo] = await db.insert(photos).values({ format: "jpeg", width: 64, height: 48 }).returning()
  await db.insert(photoSizes).values({ fileId: file!.id, photoId: photo!.id, size: "f", width: 64, height: 48 })
  return photo!
}

const createVoice = async (userId: number) => {
  const [file] = await db
    .insert(files)
    .values({ fileUniqueId: `voice-${crypto.randomUUID()}`, userId, fileType: "voice", fileSize: 128 })
    .returning()
  const [voice] = await db
    .insert(voices)
    .values({ fileId: file!.id, duration: 2, waveform: Buffer.from([1, 2, 3]) })
    .returning()
  return voice!
}

const dm = async () => {
  const sender = await createUser("multi-sender")
  const other = await createUser("multi-other")
  const chat = (await testUtils.createPrivateChat(sender, other))!
  const peerId: InputPeer = { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } }
  return { sender, other, chat, peerId }
}

const photoItem = async (userId: number, caption?: string): Promise<InputMultiMediaItem> => ({
  randomId: randomId(),
  media: { media: { oneofKind: "photo", photo: { photoId: BigInt((await createPhoto(userId)).id) } } },
  message: caption,
})

const album = async (user: DbUser, peerId: InputPeer, count: number): Promise<SendMultiMediaInput> => {
  const items: InputMultiMediaItem[] = []
  for (let index = 0; index < count; index++) items.push(await photoItem(user.id, index === 0 ? "caption" : undefined))
  return { peerId, groupedId: 77n, items }
}

const storedIn = (chatId: number) =>
  db.select().from(messages).where(eq(messages.chatId, chatId)).orderBy(asc(messages.messageId))

const sentIds = (updates: Update[]) =>
  updates.flatMap((update) =>
    update.update.oneofKind === "updateMessageId" ? [Number(update.update.updateMessageId.messageId)] : [],
  )

describe("sendMultiMedia", () => {
  setupTestLifecycle()

  test("stores the album as consecutive messages, in order, with the caption and reply on the first", async () => {
    const { sender, chat, peerId } = await dm()
    const earlier = await sendMessage({ peerId, randomId: randomId(), message: "before" }, contextFor(sender))
    const replyTo = BigInt(sentIds(earlier.updates)[0]!)
    const input = await album(sender, peerId, 10)

    const result = await sendMultiMedia({ ...input, replyToMsgId: replyTo }, handlerContext(sender))

    const stored = (await storedIn(chat.id)).slice(1)
    expect(stored.map((row) => row.messageId)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    expect(stored.map((row) => row.randomId)).toEqual(input.items.map((item) => item.randomId))
    expect(new Set(stored.map((row) => row.groupedId))).toEqual(new Set([77n]))
    expect(stored.map((row) => row.replyToMsgId)).toEqual([Number(replyTo), ...Array(9).fill(null)])
    expect(stored.map((row) => row.textEncrypted !== null)).toEqual([true, ...Array(9).fill(false)])
    expect(sentIds(result.updates)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
  })

  test("stores nothing when one item is invalid", async () => {
    const { sender, other, chat, peerId } = await dm()
    const input = await album(sender, peerId, 10)
    input.items[6] = await photoItem(other.id)

    // The caller gets the bad item's error, not an internal error from the items abandoned with it.
    const error = await sendMultiMedia(input, handlerContext(sender)).catch((error: unknown) => error)
    expect(RealtimeRpcError.is(error, RpcError_Code.INTERNAL_ERROR)).toBe(false)
    expect(String(error)).toContain("not uploaded by you")
    expect(await storedIn(chat.id)).toHaveLength(0)
  })

  test("two concurrent sends of the same album store it once and both get its ids", async () => {
    const { sender, chat, peerId } = await dm()
    const input = await album(sender, peerId, 4)
    const [first, second] = await Promise.all([
      sendMultiMedia(input, handlerContext(sender)),
      sendMultiMedia(input, handlerContext(sender)),
    ])
    expect(await storedIn(chat.id)).toHaveLength(4)
    expect(sentIds(second.updates)).toEqual(sentIds(first.updates))
  })

  test("another sender's messages never land inside the album", async () => {
    for (let trial = 0; trial < 3; trial++) {
      const { sender, other, chat, peerId } = await dm()
      const input = await album(sender, peerId, 10)
      let stop = false
      const chatter = (async () => {
        while (!stop) await sendMessage({ peerId, randomId: randomId(), message: "hey" }, contextFor(other))
      })()
      await sendMultiMedia(input, handlerContext(sender))
      stop = true
      await chatter
      const fromSender = (await storedIn(chat.id)).filter((row) => row.fromId === sender.id).map((row) => row.messageId)
      expect(fromSender.at(-1)! - fromSender[0]!).toBe(9)
    }
  })

  test("a retry returns the stored ids and stores nothing new", async () => {
    const { sender, chat, peerId } = await dm()
    const input = await album(sender, peerId, 4)
    const first = await sendMultiMedia(input, handlerContext(sender))
    const again = await sendMultiMedia(input, handlerContext(sender))
    expect(await storedIn(chat.id)).toHaveLength(4)
    expect(sentIds(again.updates)).toEqual(sentIds(first.updates))
  })

  test("refuses items already sent one by one", async () => {
    const { sender, chat, peerId } = await dm()
    const input = await album(sender, peerId, 3)
    const firstItem = input.items[0]!
    const media = firstItem.media!.media
    if (media.oneofKind !== "photo") throw new Error("expected a photo")
    await sendMessage({ peerId, randomId: firstItem.randomId, photoId: media.photo.photoId, groupedId: 77n }, contextFor(sender))
    await expect(sendMultiMedia(input, handlerContext(sender))).rejects.toThrow()
    expect(await storedIn(chat.id)).toHaveLength(1)
  })

  test("refuses malformed albums", async () => {
    const { sender, chat, peerId } = await dm()
    const context = handlerContext(sender)
    const voice = await createVoice(sender.id)
    const two = await album(sender, peerId, 2)
    const eleven = await album(sender, peerId, 11)
    const cases: SendMultiMediaInput[] = [
      { ...two, items: two.items.slice(0, 1) },
      eleven,
      { ...two, groupedId: 0n },
      { ...two, items: [two.items[0]!, { ...two.items[1]!, randomId: two.items[0]!.randomId }] },
      { ...two, items: [two.items[0]!, { ...two.items[1]!, randomId: 0n }] },
      { ...two, items: [two.items[0]!, { randomId: randomId() }] },
      {
        ...two,
        items: [two.items[0]!, { randomId: randomId(), media: { media: { oneofKind: "voice", voice: { voiceId: BigInt(voice.id) } } } }],
      },
    ]
    for (const input of cases) await expect(sendMultiMedia(input, context)).rejects.toThrow()
    expect(await storedIn(chat.id)).toHaveLength(0)
  })
})
