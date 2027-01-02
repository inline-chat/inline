import { describe, expect, test } from "bun:test"
import { searchMessages } from "../../functions/messages.searchMessages"
import { collapseHistory } from "../../functions/messages.collapseHistory"
import { testUtils, setupTestLifecycle } from "../setup"
import { db } from "../../db"
import * as schema from "../../db/schema"
import { encrypt } from "../../modules/encryption/encryption"
import { SearchMessagesFilter } from "@inline-chat/protocol/core"
import { and, eq } from "drizzle-orm"
import { bootstrapSearchDocuments, runCloudSearchIndexBatch } from "../../modules/search/cloudIndex"

type SearchInput = Omit<Parameters<typeof searchMessages>[0], "peerId">

const makeFunctionContext = (userId: number): any => ({
  currentUserId: userId,
  currentSessionId: 1,
})

describe("searchMessages", () => {
  setupTestLifecycle()

  test("returns most-recent messages matching all keywords", async () => {
    const userA = (await testUtils.createUser("search-a@example.com"))!
    const userB = (await testUtils.createUser("search-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    await testUtils.createTestMessage({
      messageId: 1,
      chatId: chat.id,
      fromId: userA.id,
      text: "alpha beta",
    })
    await testUtils.createTestMessage({
      messageId: 2,
      chatId: chat.id,
      fromId: userA.id,
      text: "alpha only",
    })
    await testUtils.createTestMessage({
      messageId: 3,
      chatId: chat.id,
      fromId: userA.id,
      text: "beta Alpha",
    })

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: ["ALPHA beta"],
      },
      makeFunctionContext(userA.id),
    )

    const ids = result.messages.map((message) => Number(message.id))
    const texts = result.messages.map((message) => message.message)

    expect(ids).toEqual([3, 1])
    expect(texts).toEqual(["beta Alpha", "alpha beta"])
  })

  test("matches any query group", async () => {
    const userA = (await testUtils.createUser("search-or-a@example.com"))!
    const userB = (await testUtils.createUser("search-or-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    await testUtils.createTestMessage({
      messageId: 1,
      chatId: chat.id,
      fromId: userA.id,
      text: "alpha beta",
    })
    await testUtils.createTestMessage({
      messageId: 2,
      chatId: chat.id,
      fromId: userA.id,
      text: "gamma delta",
    })
    await testUtils.createTestMessage({
      messageId: 3,
      chatId: chat.id,
      fromId: userA.id,
      text: "epsilon zeta",
    })

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: ["alpha beta", "delta"],
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages.map((message) => Number(message.id))).toEqual([2, 1])
  })

  test("rejects empty queries", async () => {
    const userA = (await testUtils.createUser("search-c@example.com"))!
    const userB = (await testUtils.createUser("search-d@example.com"))!
    await testUtils.createPrivateChat(userA, userB)

    await expect(
      searchMessages(
        {
          peerId: {
            type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
          },
          queries: ["   "],
        },
        makeFunctionContext(userA.id),
      ),
    ).rejects.toThrow()
  })

  test("allows empty queries with document filter", async () => {
    const userA = (await testUtils.createUser("search-doc-filter-a@example.com"))!
    const userB = (await testUtils.createUser("search-doc-filter-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    const [file] = await db
      .insert(schema.files)
      .values({
        fileUniqueId: "file-search-doc-filter-1",
        userId: userA.id,
        mimeType: "application/pdf",
        fileSize: 10,
      })
      .returning()

    const [document] = await db
      .insert(schema.documents)
      .values({
        fileId: file!.id,
      })
      .returning()

    await db
      .insert(schema.messages)
      .values({
        messageId: 1,
        chatId: chat.id,
        fromId: userA.id,
        mediaType: "document",
        documentId: document!.id,
      })
      .execute()

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: [],
        filter: SearchMessagesFilter.FILTER_DOCUMENTS,
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages.map((message) => Number(message.id))).toEqual([1])
  })

  test("allows empty queries with links filter", async () => {
    const userA = (await testUtils.createUser("search-links-filter-a@example.com"))!
    const userB = (await testUtils.createUser("search-links-filter-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    await db
      .insert(schema.messages)
      .values({
        messageId: 1,
        chatId: chat.id,
        fromId: userA.id,
        text: "no links here",
        hasLink: false,
      })
      .execute()

    await db
      .insert(schema.messages)
      .values({
        messageId: 2,
        chatId: chat.id,
        fromId: userA.id,
        text: "https://inline.chat",
        hasLink: true,
      })
      .execute()

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: [],
        filter: SearchMessagesFilter.FILTER_LINKS,
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages.map((message) => Number(message.id))).toEqual([2])
  })

  test("allows empty queries with voice memos filter", async () => {
    const userA = (await testUtils.createUser("search-voice-filter-a@example.com"))!
    const userB = (await testUtils.createUser("search-voice-filter-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    const [file] = await db
      .insert(schema.files)
      .values({
        fileUniqueId: "file-search-voice-filter-1",
        userId: userA.id,
        mimeType: "audio/mp4",
        fileSize: 42,
      })
      .returning()

    const [voice] = await db
      .insert(schema.voices)
      .values({
        fileId: file!.id,
        duration: 12,
      })
      .returning()

    await db
      .insert(schema.messages)
      .values({
        messageId: 1,
        chatId: chat.id,
        fromId: userA.id,
        text: "not a voice memo",
      })
      .execute()

    await db
      .insert(schema.messages)
      .values({
        messageId: 2,
        chatId: chat.id,
        fromId: userA.id,
        mediaType: "voice",
        voiceId: voice!.id,
      })
      .execute()

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: [],
        filter: SearchMessagesFilter.FILTER_VOICE_MEMOS,
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages.map((message) => Number(message.id))).toEqual([2])
    expect(result.messages[0]?.media?.media.oneofKind).toBe("voice")
  })

  test("applies media filters when searching text", async () => {
    const userA = (await testUtils.createUser("search-media-filter-a@example.com"))!
    const userB = (await testUtils.createUser("search-media-filter-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    await testUtils.createTestMessage({
      messageId: 1,
      chatId: chat.id,
      fromId: userA.id,
      text: "alpha",
    })

    const [photo] = await db
      .insert(schema.photos)
      .values({
        format: "jpeg",
      })
      .returning()

    const encrypted = encrypt("alpha")

    await db
      .insert(schema.messages)
      .values({
        messageId: 2,
        chatId: chat.id,
        fromId: userA.id,
        mediaType: "photo",
        photoId: photo!.id,
        textEncrypted: encrypted.encrypted,
        textIv: encrypted.iv,
        textTag: encrypted.authTag,
      })
      .execute()

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: ["alpha"],
        filter: SearchMessagesFilter.FILTER_PHOTOS,
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages.map((message) => Number(message.id))).toEqual([2])
  })

  test("respects offset_id with media filters", async () => {
    const userA = (await testUtils.createUser("search-offset-a@example.com"))!
    const userB = (await testUtils.createUser("search-offset-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    const [photo] = await db
      .insert(schema.photos)
      .values({
        format: "jpeg",
      })
      .returning()

    await db
      .insert(schema.messages)
      .values({
        messageId: 1,
        chatId: chat.id,
        fromId: userA.id,
        mediaType: "photo",
        photoId: photo!.id,
      })
      .execute()

    const [videoFile] = await db
      .insert(schema.files)
      .values({
        fileUniqueId: "file-search-video-1",
        userId: userA.id,
        mimeType: "video/mp4",
        fileSize: 120,
      })
      .returning()

    const [video] = await db
      .insert(schema.videos)
      .values({
        fileId: videoFile!.id,
      })
      .returning()

    await db
      .insert(schema.messages)
      .values({
        messageId: 2,
        chatId: chat.id,
        fromId: userA.id,
        mediaType: "video",
        videoId: video!.id,
      })
      .execute()

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: [],
        filter: SearchMessagesFilter.FILTER_PHOTO_VIDEO,
        offsetId: 2n,
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages.map((message) => Number(message.id))).toEqual([1])
  })

  test("matches keywords in attached document file name", async () => {
    const userA = (await testUtils.createUser("search-file-a@example.com"))!
    const userB = (await testUtils.createUser("search-file-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    const [file] = await db
      .insert(schema.files)
      .values({
        fileUniqueId: "file-search-doc-1",
        userId: userA.id,
        mimeType: "application/pdf",
        fileSize: 123,
      })
      .returning()

    const encryptedFileName = encrypt("Quarterly_Report_2025.pdf")

    const [document] = await db
      .insert(schema.documents)
      .values({
        fileId: file!.id,
        fileName: encryptedFileName.encrypted,
        fileNameIv: encryptedFileName.iv,
        fileNameTag: encryptedFileName.authTag,
      })
      .returning()

    await db
      .insert(schema.messages)
      .values({
        messageId: 1,
        chatId: chat.id,
        fromId: userA.id,
        mediaType: "document",
        documentId: document!.id,
      })
      .execute()

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: ["report 2025"],
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages.length).toBe(1)

    const media = result.messages[0]?.media?.media
    expect(media?.oneofKind).toBe("document")
    if (media?.oneofKind === "document") {
      expect(media.document.document!.fileName).toBe("Quarterly_Report_2025.pdf")
    }
  })

  test("handles large datasets without excessive time or memory", async () => {
    const userA = (await testUtils.createUser("search-big-a@example.com"))!
    const userB = (await testUtils.createUser("search-big-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    const totalMessages = 12000
    const matchEvery = 100
    const limit = 25
    const batchSize = 1000

    const matchEncrypted = encrypt("alpha beta gamma")
    const otherEncrypted = encrypt("lorem ipsum dolor sit amet")

    for (let start = 1; start <= totalMessages; start += batchSize) {
      const rows: Array<{
        messageId: number
        chatId: number
        fromId: number
        textEncrypted: Buffer
        textIv: Buffer
        textTag: Buffer
      }> = []

      const end = Math.min(totalMessages, start + batchSize - 1)
      for (let messageId = start; messageId <= end; messageId += 1) {
        const encrypted = messageId % matchEvery === 0 ? matchEncrypted : otherEncrypted
        rows.push({
          messageId,
          chatId: chat.id,
          fromId: userA.id,
          textEncrypted: encrypted.encrypted,
          textIv: encrypted.iv,
          textTag: encrypted.authTag,
        })
      }

      await db.insert(schema.messages).values(rows).execute()
      rows.length = 0
    }

    const expectedIds: number[] = []
    for (let messageId = totalMessages; messageId >= 1 && expectedIds.length < limit; messageId -= 1) {
      if (messageId % matchEvery === 0) {
        expectedIds.push(messageId)
      }
    }

    const memoryBefore = process.memoryUsage().heapUsed
    const startTime = performance.now()

    const result = await searchMessages(
      {
        peerId: {
          type: { oneofKind: "user", user: { userId: BigInt(userB.id) } },
        },
        queries: ["alpha beta"],
        limit,
      },
      makeFunctionContext(userA.id),
    )

    const durationMs = performance.now() - startTime
    const memoryAfter = process.memoryUsage().heapUsed
    const memoryDelta = Math.max(0, memoryAfter - memoryBefore)

    expect(result.messages.length).toBe(limit)
    expect(result.messages.map((message) => Number(message.id))).toEqual(expectedIds)
    expect(durationMs).toBeLessThan(5000)
    expect(memoryDelta).toBeLessThan(250 * 1024 * 1024)
  })
  test("count_only returns the exact total and no messages", async () => {
    const userA = (await testUtils.createUser("search-count-a@example.com"))!
    const userB = (await testUtils.createUser("search-count-b@example.com"))!
    const { chat } = await testUtils.createPrivateChatWithOptionalDialog({
      userA,
      userB,
      createDialogForUserA: true,
      createDialogForUserB: true,
    })

    for (let messageId = 1; messageId <= 7; messageId++) {
      await testUtils.createTestMessage({
        messageId,
        chatId: chat.id,
        fromId: userA.id,
        text: messageId % 2 === 1 ? `deploy ${messageId}` : `other ${messageId}`,
      })
    }

    const result = await searchMessages(
      {
        peerId: { type: { oneofKind: "user", user: { userId: BigInt(userB.id) } } },
        queries: ["deploy"],
        limit: 1,
        countOnly: true,
      },
      makeFunctionContext(userA.id),
    )

    expect(result.messages).toEqual([])
    expect(result.totalCount).toBe(4)
  })

  test("count_only skips history the viewer cleared", async () => {
    const userA = (await testUtils.createUser("search-count-c@example.com"))!
    const userB = (await testUtils.createUser("search-count-d@example.com"))!
    const { chat } = await testUtils.createPrivateChatWithOptionalDialog({
      userA,
      userB,
      createDialogForUserA: true,
      createDialogForUserB: true,
    })

    for (let messageId = 1; messageId <= 6; messageId++) {
      await testUtils.createTestMessage({ messageId, chatId: chat.id, fromId: userA.id, text: `deploy ${messageId}` })
    }
    await db
      .update(schema.dialogs)
      .set({ collapsedMaxId: 4 })
      .where(and(eq(schema.dialogs.chatId, chat.id), eq(schema.dialogs.userId, userA.id)))

    const peerId = { type: { oneofKind: "user" as const, user: { userId: BigInt(userB.id) } } }
    const forA = await searchMessages({ peerId, queries: ["deploy"], countOnly: true }, makeFunctionContext(userA.id))
    expect(forA.totalCount).toBe(2)

    const forB = await searchMessages(
      { peerId: { type: { oneofKind: "user" as const, user: { userId: BigInt(userA.id) } } }, queries: ["deploy"], countOnly: true },
      makeFunctionContext(userB.id),
    )
    expect(forB.totalCount).toBe(6)
  })

  test("count_only needs a query or a media filter", async () => {
    const userA = (await testUtils.createUser("search-count-e@example.com"))!
    const userB = (await testUtils.createUser("search-count-f@example.com"))!
    await testUtils.createPrivateChat(userA, userB)
    const peerId = { type: { oneofKind: "user" as const, user: { userId: BigInt(userB.id) } } }

    await expect(
      searchMessages({ peerId, queries: [], countOnly: true }, makeFunctionContext(userA.id)),
    ).rejects.toThrow()
    // Links are found by scanning text, so they still need a query to count.
    await expect(
      searchMessages(
        { peerId, queries: [], filter: SearchMessagesFilter.FILTER_LINKS, countOnly: true },
        makeFunctionContext(userA.id),
      ),
    ).rejects.toThrow()
  })

  test("count_only counts photos and videos with a media filter alone", async () => {
    const userA = (await testUtils.createUser("search-count-g@example.com"))!
    const userB = (await testUtils.createUser("search-count-h@example.com"))!
    const { chat } = await testUtils.createPrivateChatWithOptionalDialog({
      userA,
      userB,
      createDialogForUserA: true,
      createDialogForUserB: true,
    })

    for (let messageId = 1; messageId <= 5; messageId++) {
      const [photo] = await db.insert(schema.photos).values({ format: "jpeg" }).returning()
      await db
        .insert(schema.messages)
        .values({ messageId, chatId: chat.id, fromId: userA.id, mediaType: "photo", photoId: photo!.id })
        .execute()
    }
    const [videoFile] = await db
      .insert(schema.files)
      .values({ fileUniqueId: "file-count-video-1", userId: userA.id, mimeType: "video/mp4", fileSize: 120 })
      .returning()
    const [video] = await db.insert(schema.videos).values({ fileId: videoFile!.id }).returning()
    await db
      .insert(schema.messages)
      .values({ messageId: 6, chatId: chat.id, fromId: userA.id, mediaType: "video", videoId: video!.id })
      .execute()
    const [sticker] = await db.insert(schema.photos).values({ format: "png" }).returning()
    await db
      .insert(schema.messages)
      .values({ messageId: 7, chatId: chat.id, fromId: userA.id, mediaType: "photo", photoId: sticker!.id, isSticker: true })
      .execute()
    await testUtils.createTestMessage({ messageId: 8, chatId: chat.id, fromId: userA.id, text: "no media" })
    await db
      .update(schema.dialogs)
      .set({ collapsedMaxId: 2 })
      .where(and(eq(schema.dialogs.chatId, chat.id), eq(schema.dialogs.userId, userA.id)))

    const peerFromA = { type: { oneofKind: "user" as const, user: { userId: BigInt(userB.id) } } }
    const peerFromB = { type: { oneofKind: "user" as const, user: { userId: BigInt(userA.id) } } }
    const media = { queries: [], filter: SearchMessagesFilter.FILTER_PHOTO_VIDEO, countOnly: true }

    const forA = await searchMessages({ peerId: peerFromA, ...media }, makeFunctionContext(userA.id))
    expect(forA.messages).toEqual([])
    // Photos 3-5 and the video; the sticker, the text message and cleared history are left out.
    expect(forA.totalCount).toBe(4)

    const forB = await searchMessages({ peerId: peerFromB, ...media }, makeFunctionContext(userB.id))
    expect(forB.totalCount).toBe(6)

    const videos = await searchMessages(
      { peerId: peerFromB, queries: [], filter: SearchMessagesFilter.FILTER_VIDEOS, countOnly: true },
      makeFunctionContext(userB.id),
    )
    expect(videos.totalCount).toBe(1)
  })

  test("pages skip history the viewer cleared, matching the count", async () => {
    const userA = (await testUtils.createUser("search-cleared-a@example.com"))!
    const userB = (await testUtils.createUser("search-cleared-b@example.com"))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!

    // Photos with captions, so text search, media pages and media counts all see every message.
    for (let messageId = 1; messageId <= 6; messageId++) {
      const [photo] = await db.insert(schema.photos).values({ format: "jpeg" }).returning()
      const caption = encrypt(`deploy ${messageId}`)
      await db.insert(schema.messages).values({
        messageId,
        chatId: chat.id,
        fromId: userA.id,
        mediaType: "photo",
        photoId: photo!.id,
        textEncrypted: caption.encrypted,
        textIv: caption.iv,
        textTag: caption.authTag,
      })
    }
    await db.update(schema.chats).set({ lastMsgId: 6 }).where(eq(schema.chats.id, chat.id))
    const peerFromA = { type: { oneofKind: "user" as const, user: { userId: BigInt(userB.id) } } }
    const peerFromB = { type: { oneofKind: "user" as const, user: { userId: BigInt(userA.id) } } }
    await collapseHistory({ peerId: peerFromA, maxId: 4n }, testUtils.functionContext({ userId: userA.id }))

    const view = async (userId: number, peerId: typeof peerFromA, input: SearchInput) => {
      const page = await searchMessages({ peerId, ...input }, makeFunctionContext(userId))
      const count = await searchMessages({ peerId, ...input, countOnly: true }, makeFunctionContext(userId))
      return { ids: page.messages.map((message) => Number(message.id)), count: count.totalCount }
    }
    const text: SearchInput = { queries: ["deploy"] }
    const media: SearchInput = { queries: [], filter: SearchMessagesFilter.FILTER_PHOTOS }
    const textInMedia: SearchInput = { queries: ["deploy"], filter: SearchMessagesFilter.FILTER_PHOTOS }

    for (const input of [text, media, textInMedia]) {
      expect(await view(userA.id, peerFromA, input)).toEqual({ ids: [6, 5], count: 2 })
      expect(await view(userA.id, peerFromA, { ...input, offsetId: 6n })).toEqual({ ids: [5], count: 2 })
      expect(await view(userA.id, peerFromA, { ...input, offsetId: 5n })).toEqual({ ids: [], count: 2 })
      expect(await view(userB.id, peerFromB, input)).toEqual({ ids: [6, 5, 4, 3, 2, 1], count: 6 })
    }
  })
})

/** Index the whole history, as the worker does once the backfill completes. */
async function indexHistory() {
  while (!(await bootstrapSearchDocuments())) {}
  for (;;) {
    const batch = await runCloudSearchIndexBatch({ limit: 100 })
    expect(batch.failed).toBe(0)
    if (batch.examined === 0) return
  }
}

describe("searchMessages from the word index", () => {
  setupTestLifecycle()

  async function chatWith(texts: string[]) {
    const tag = crypto.randomUUID().slice(0, 8)
    const userA = (await testUtils.createUser(`index-a-${tag}@example.com`))!
    const userB = (await testUtils.createUser(`index-b-${tag}@example.com`))!
    const chat = (await testUtils.createPrivateChat(userA, userB))!
    for (const [index, text] of texts.entries()) {
      await testUtils.createTestMessage({ messageId: index + 1, chatId: chat.id, fromId: userA.id, text })
    }
    const peerId = { type: { oneofKind: "user" as const, user: { userId: BigInt(userB.id) } } }
    const search = async (queries: string[], extra: { offsetId?: bigint; countOnly?: boolean } = {}) =>
      searchMessages({ peerId, queries, ...extra }, makeFunctionContext(userA.id))
    return { chat, userA, userB, peerId, search }
  }

  test("an indexed chat matches whole words, newest first, with paging and counts", async () => {
    const { search } = await chatWith(["alpha beta", "alphabet soup", "beta Alpha", "alpha only"])
    await indexHistory()

    const ids = async (queries: string[], offsetId?: bigint) =>
      (await search(queries, { offsetId })).messages.map((message) => Number(message.id))
    expect(await ids(["alpha"])).toEqual([4, 3, 1])
    expect(await ids(["ALPHA beta"])).toEqual([3, 1])
    expect(await ids(["alpha"], 3n)).toEqual([1])
    expect(await ids(["soup", "only"])).toEqual([4, 2])
    expect((await search(["alpha"], { countOnly: true })).totalCount).toBe(3)
  })

  test("a quoted phrase needs its words in order", async () => {
    const { search } = await chatWith(["release plan ready", "plan the release"])
    await indexHistory()

    const result = await search(['"release plan"'])
    expect(result.messages.map((message) => Number(message.id))).toEqual([1])
    expect((await search(['"release plan"'], { countOnly: true })).totalCount).toBe(1)
  })

  test("a quoted phrase keeps its repeated words, indexed or not", async () => {
    const { search } = await chatWith([
      "we review the plan\nand the budget today",
      "the plan and the review of the budget",
      'he said "review the plan" twice',
    ])
    const ids = async (query: string) => (await search([query])).messages.map((message) => Number(message.id))
    const check = async () => {
      expect(await ids('"review the plan and the budget"')).toEqual([1])
      expect(await ids('"review the plan" budget')).toEqual([1])
      expect(await ids("review the plan the")).toEqual([3, 2, 1])
    }
    await check()
    // Without a closed quote the mark is searched as typed.
    expect(await ids('"review')).toEqual([3])
    await indexHistory()
    await check()
  })

  test("an indexed attachment filename matches by its words", async () => {
    const { chat, userA, search } = await chatWith([])
    const [file] = await db
      .insert(schema.files)
      .values({ fileUniqueId: "file-index-doc-1", userId: userA.id, mimeType: "application/pdf", fileSize: 123 })
      .returning()
    const name = encrypt("Quarterly_Report_2025.pdf")
    const [document] = await db
      .insert(schema.documents)
      .values({ fileId: file!.id, fileName: name.encrypted, fileNameIv: name.iv, fileNameTag: name.authTag })
      .returning()
    await db
      .insert(schema.messages)
      .values({ messageId: 1, chatId: chat.id, fromId: userA.id, mediaType: "document", documentId: document!.id })
    await indexHistory()

    expect((await search(["report 2025"])).messages).toHaveLength(1)
    expect((await search(["report"], { countOnly: true })).totalCount).toBe(1)
  })

  test("until every message is indexed, the chat is scanned for substrings", async () => {
    const { chat, userA, search } = await chatWith(["alphabet soup"])
    await indexHistory()
    expect((await search(["alpha"])).messages).toHaveLength(0)

    // A new message waits for the worker, so the index can't answer for this chat yet.
    await testUtils.createTestMessage({ messageId: 2, chatId: chat.id, fromId: userA.id, text: "alphanumeric" })
    expect((await search(["alpha"])).messages.map((message) => Number(message.id))).toEqual([2, 1])
    await indexHistory()
    expect((await search(["alpha"])).messages).toHaveLength(0)
  })

  test("an indexed chat skips history the viewer cleared in pages and counts", async () => {
    const { chat, userA, userB, peerId, search } = await chatWith(["alpha one", "alpha two", "alpha three", "alphabet four"])
    await indexHistory()
    await db.update(schema.chats).set({ lastMsgId: 4 }).where(eq(schema.chats.id, chat.id))
    await collapseHistory({ peerId, maxId: 2n }, testUtils.functionContext({ userId: userA.id }))

    // Whole words only, so leaving out "alphabet four" shows the index answered.
    expect((await search(["alpha"])).messages.map((message) => Number(message.id))).toEqual([3])
    expect((await search(["alpha"], { offsetId: 3n })).messages).toHaveLength(0)
    expect((await search(["alpha"], { countOnly: true })).totalCount).toBe(1)

    const peerFromB = { type: { oneofKind: "user" as const, user: { userId: BigInt(userA.id) } } }
    const forB = await searchMessages({ peerId: peerFromB, queries: ["alpha"] }, makeFunctionContext(userB.id))
    expect(forB.messages.map((message) => Number(message.id))).toEqual([3, 2, 1])
    const countForB = await searchMessages({ peerId: peerFromB, queries: ["alpha"], countOnly: true }, makeFunctionContext(userB.id))
    expect(countForB.totalCount).toBe(3)
  })
})
