import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { and, eq } from "drizzle-orm"
import { setChatAutoDelete } from "@in/server/functions/messages.setChatAutoDelete"
import { db } from "@in/server/db"
import * as schema from "@in/server/db/schema"
import { UpdatesModel } from "@in/server/db/models/updates"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { sweepAutoDelete, AUTO_DELETE_SLACK_SECONDS } from "@in/server/modules/autoDelete/sweeper"
import { clearExpiredChatHistory } from "@in/server/modules/historyClear"
import { decryptSystemMessagePayload } from "@in/server/modules/systemMessages"
import { encodeChat } from "@in/server/realtime/encoders/encodeChat"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { setupTestLifecycle, testUtils } from "../setup"

const DAY = 86_400
const HOUR = 3_600

const inputPeerForChat = (chatId: number) => ({
  type: { oneofKind: "chat" as const, chat: { chatId: BigInt(chatId) } },
})

const inputPeerForUser = (userId: number) => ({
  type: { oneofKind: "user" as const, user: { userId: BigInt(userId) } },
})

const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000)

const insertMessage = async (input: { chatId: number; messageId: number; fromId: number; date: Date }) => {
  await db.insert(schema.messages).values({ ...input, text: `message ${input.messageId}` })
  await db
    .update(schema.chats)
    .set({ lastMsgId: input.messageId, messageIdCounter: input.messageId })
    .where(eq(schema.chats.id, input.chatId))
}

const messageIds = async (chatId: number) =>
  (
    await db
      .select({ messageId: schema.messages.messageId })
      .from(schema.messages)
      .where(eq(schema.messages.chatId, chatId))
      .orderBy(schema.messages.messageId)
  ).map((row) => row.messageId)

const chatRow = async (chatId: number) => {
  const [chat] = await db.select().from(schema.chats).where(eq(schema.chats.id, chatId)).limit(1)
  return chat
}

const chatUpdates = async (chatId: number) =>
  (
    await db
      .select()
      .from(schema.updates)
      .where(and(eq(schema.updates.bucket, UpdateBucket.Chat), eq(schema.updates.entityId, chatId)))
      .orderBy(schema.updates.seq)
  ).map((row) => UpdatesModel.decrypt(row).payload.update)

const serviceMessages = async (chatId: number) => {
  const rows = await db
    .select()
    .from(schema.messages)
    .where(eq(schema.messages.chatId, chatId))
    .orderBy(schema.messages.messageId)
  return rows.flatMap((row) =>
    row.systemMessageEncrypted && row.systemMessageIv && row.systemMessageTag
      ? [
          {
            fromId: row.fromId,
            payload: decryptSystemMessagePayload({
              encrypted: row.systemMessageEncrypted,
              iv: row.systemMessageIv,
              authTag: row.systemMessageTag,
            }),
          },
        ]
      : [],
  )
}

const createDm = async (prefix: string) => {
  const userA = await testUtils.createUser(`${prefix}-a@example.com`)
  const userB = await testUtils.createUser(`${prefix}-b@example.com`)
  const chat = await testUtils.createPrivateChat(userA, userB)
  if (!chat) throw new Error("Private chat not created")
  return { userA, userB, chat }
}

setupTestLifecycle()

describe("messages.setChatAutoDelete", () => {

  test("turning it on in a DM saves it, clears older history now and posts a service message", async () => {
    const { userA, userB, chat } = await createDm("auto-delete-on")
    await insertMessage({ chatId: chat.id, messageId: 1, fromId: userA.id, date: secondsAgo(10 * DAY) })
    await insertMessage({ chatId: chat.id, messageId: 2, fromId: userB.id, date: secondsAgo(HOUR) })

    const result = await setChatAutoDelete(
      { peer: inputPeerForUser(userB.id), period: 7 * DAY },
      testUtils.functionContext({ userId: userA.id }),
    )

    expect(result.updates.map((update) => update.update.oneofKind)).toEqual(["chatInfo", "clearChatHistory"])
    const chatInfo = result.updates[0]?.update
    expect(chatInfo?.oneofKind === "chatInfo" ? chatInfo.chatInfo.autoDeletePeriod : undefined).toBe(7 * DAY)

    const saved = await chatRow(chat.id)
    expect(saved?.autoDeletePeriod).toBe(7 * DAY)
    expect(encodeChat(saved!, { encodingForUserId: userA.id }).autoDeletePeriod).toBe(7 * DAY)

    // Message 1 is past the period; 2 is recent; 3 is the service message.
    expect(await messageIds(chat.id)).toEqual([2, 3])
    const notices = await serviceMessages(chat.id)
    expect(notices).toHaveLength(1)
    expect(notices[0]?.fromId).toBe(userA.id)
    expect(notices[0]?.payload.event).toEqual({ oneofKind: "autoDelete", autoDelete: { period: 7 * DAY } })

    const persisted = await chatUpdates(chat.id)
    expect(persisted.map((update) => update.oneofKind)).toEqual(["chatInfo", "clearChatHistory", "newMessage"])
    const persistedInfo = persisted[0]
    expect(persistedInfo?.oneofKind === "chatInfo" ? persistedInfo.chatInfo.autoDeletePeriod : undefined).toBe(7 * DAY)
  })

  test("turning it on clears more than one pass of older history before answering", async () => {
    const { userA, userB, chat } = await createDm("auto-delete-backlog-now")
    const old = 1_200
    await db.insert(schema.messages).values(
      Array.from({ length: old }, (_, index) => ({
        chatId: chat.id,
        messageId: index + 1,
        fromId: userA.id,
        date: secondsAgo(30 * DAY - index),
        text: `message ${index + 1}`,
      })),
    )
    await insertMessage({ chatId: chat.id, messageId: old + 1, fromId: userB.id, date: secondsAgo(HOUR) })

    const result = await setChatAutoDelete(
      { peer: inputPeerForUser(userB.id), period: 7 * DAY },
      testUtils.functionContext({ userId: userA.id }),
    )

    // Two capped passes, both before the answer; then the recent message and the service message.
    expect(result.updates.map((update) => update.update.oneofKind)).toEqual(["chatInfo", "clearChatHistory", "clearChatHistory"])
    expect(await messageIds(chat.id)).toEqual([old + 1, old + 2])
  })

  test("the same value is a no-op and turning it off keeps history", async () => {
    const { userA, userB, chat } = await createDm("auto-delete-off")
    const context = testUtils.functionContext({ userId: userB.id })
    await setChatAutoDelete({ peer: inputPeerForUser(userA.id), period: DAY }, context)
    const updatesAfterOn = (await chatUpdates(chat.id)).length

    expect((await setChatAutoDelete({ peer: inputPeerForUser(userA.id), period: DAY }, context)).updates).toEqual([])
    expect((await chatUpdates(chat.id)).length).toBe(updatesAfterOn)

    await insertMessage({ chatId: chat.id, messageId: 10, fromId: userA.id, date: secondsAgo(3 * DAY) })
    const off = await setChatAutoDelete({ peer: inputPeerForUser(userA.id), period: 0 }, context)

    expect(off.updates.map((update) => update.update.oneofKind)).toEqual(["chatInfo"])
    expect((await chatRow(chat.id))?.autoDeletePeriod).toBeNull()
    expect(await messageIds(chat.id)).toContain(10)
    const notices = await serviceMessages(chat.id)
    expect(notices.map((notice) => notice.payload.event)).toEqual([
      { oneofKind: "autoDelete", autoDelete: { period: DAY } },
      { oneofKind: "autoDelete", autoDelete: { period: 0 } },
    ])
  })

  test("rejects periods that are not whole days from 1 to 365", async () => {
    const { userA, userB } = await createDm("auto-delete-invalid")
    const context = testUtils.functionContext({ userId: userA.id })
    for (const period of [-DAY, HOUR, DAY + 1, 366 * DAY]) {
      await expect(
        setChatAutoDelete({ peer: inputPeerForUser(userB.id), period }, context),
      ).rejects.toMatchObject({ code: RealtimeRpcError.Code.BAD_REQUEST })
    }
  })

  test("uses the Delete History rule in space threads", async () => {
    const space = await testUtils.createSpace("auto-delete-permissions")
    if (!space) throw new Error("Space not created")
    const creator = await testUtils.createUser("auto-delete-creator@example.com")
    const admin = await testUtils.createUser("auto-delete-admin@example.com")
    const member = await testUtils.createUser("auto-delete-member@example.com")
    await db.insert(schema.members).values([
      { spaceId: space.id, userId: creator.id, role: "member" as const, canAccessPublicChats: true },
      { spaceId: space.id, userId: admin.id, role: "admin" as const, canAccessPublicChats: true },
      { spaceId: space.id, userId: member.id, role: "member" as const, canAccessPublicChats: true },
    ])
    const thread = await testUtils.createChat(space.id, "Retention", "thread", true, creator.id)
    if (!thread) throw new Error("Thread not created")

    await expect(
      setChatAutoDelete({ peer: inputPeerForChat(thread.id), period: DAY }, testUtils.functionContext({ userId: member.id })),
    ).rejects.toMatchObject({ code: RealtimeRpcError.Code.SPACE_ADMIN_REQUIRED })

    await setChatAutoDelete({ peer: inputPeerForChat(thread.id), period: DAY }, testUtils.functionContext({ userId: creator.id }))
    await setChatAutoDelete({ peer: inputPeerForChat(thread.id), period: 7 * DAY }, testUtils.functionContext({ userId: admin.id }))
    expect((await chatRow(thread.id))?.autoDeletePeriod).toBe(7 * DAY)
  })
})

describe("auto-delete sweeper", () => {
  test("clears chats once their oldest message is past the period plus the slack", async () => {
    const { userA, userB, chat: due } = await createDm("auto-delete-sweep-due")
    const { userA: otherA, chat: early } = await createDm("auto-delete-sweep-early")
    const { userA: offA, chat: off } = await createDm("auto-delete-sweep-off")
    await db.update(schema.chats).set({ autoDeletePeriod: DAY }).where(eq(schema.chats.id, due.id))
    await db.update(schema.chats).set({ autoDeletePeriod: DAY }).where(eq(schema.chats.id, early.id))

    await insertMessage({ chatId: due.id, messageId: 1, fromId: userA.id, date: secondsAgo(DAY + AUTO_DELETE_SLACK_SECONDS + 60) })
    await insertMessage({ chatId: due.id, messageId: 2, fromId: userB.id, date: secondsAgo(DAY - 60) })
    // Past the period but inside the slack: waits so clears come in hour-sized steps.
    await insertMessage({ chatId: early.id, messageId: 1, fromId: otherA.id, date: secondsAgo(DAY + 60) })
    await insertMessage({ chatId: off.id, messageId: 1, fromId: offA.id, date: secondsAgo(30 * DAY) })

    const sweep = await sweepAutoDelete()

    expect(sweep).toEqual({ dueChats: 1, clearedChats: 1, failedChats: 0, passes: 1 })
    expect(await messageIds(due.id)).toEqual([2])
    expect(await messageIds(early.id)).toEqual([1])
    expect(await messageIds(off.id)).toEqual([1])

    const [clear] = await chatUpdates(due.id)
    expect(clear?.oneofKind).toBe("clearChatHistory")
    if (clear?.oneofKind === "clearChatHistory") {
      expect(Number(clear.clearChatHistory.beforeDate)).toBeGreaterThan(Math.floor(Date.now() / 1000) - DAY - 60)
      expect(clear.clearChatHistory.deleteReplyThreads).toBe(true)
    }

    // Nothing is due any more: no second update.
    expect(await sweepAutoDelete()).toEqual({ dueChats: 0, clearedChats: 0, failedChats: 0, passes: 0 })
    expect(await chatUpdates(due.id)).toHaveLength(1)
  })

  test("deletes reply threads anchored to expired messages", async () => {
    const space = await testUtils.createSpace("auto-delete-replies")
    if (!space) throw new Error("Space not created")
    const owner = await testUtils.createUser("auto-delete-replies-owner@example.com")
    await db.insert(schema.members).values({ spaceId: space.id, userId: owner.id, role: "owner", canAccessPublicChats: true })
    const thread = await testUtils.createChat(space.id, "Parent", "thread", true, owner.id)
    if (!thread) throw new Error("Thread not created")
    await db.update(schema.chats).set({ autoDeletePeriod: 7 * DAY }).where(eq(schema.chats.id, thread.id))

    await insertMessage({ chatId: thread.id, messageId: 1, fromId: owner.id, date: secondsAgo(10 * DAY) })
    await insertMessage({ chatId: thread.id, messageId: 2, fromId: owner.id, date: secondsAgo(HOUR) })
    const [replyThread] = await db
      .insert(schema.chats)
      .values({
        type: "thread",
        spaceId: space.id,
        title: "Replies",
        publicThread: true,
        createdBy: owner.id,
        parentChatId: thread.id,
        parentMessageId: 1,
      })
      .returning()
    if (!replyThread) throw new Error("Reply thread not created")
    // A recent reply to an expired message goes with it.
    await insertMessage({ chatId: replyThread.id, messageId: 1, fromId: owner.id, date: secondsAgo(HOUR) })

    expect((await sweepAutoDelete()).clearedChats).toBe(1)
    expect(await messageIds(thread.id)).toEqual([2])
    expect(await chatRow(replyThread.id)).toBeUndefined()
  })

  test("leaves the chat alone when its period changed after it was picked", async () => {
    const { userA, chat } = await createDm("auto-delete-race")
    await db.update(schema.chats).set({ autoDeletePeriod: 7 * DAY }).where(eq(schema.chats.id, chat.id))
    await insertMessage({ chatId: chat.id, messageId: 1, fromId: userA.id, date: secondsAgo(30 * DAY) })
    const picked = await chatRow(chat.id)
    await db.update(schema.chats).set({ autoDeletePeriod: null }).where(eq(schema.chats.id, chat.id))

    const result = await clearExpiredChatHistory({ chat: picked!, period: 7 * DAY, cutoffDate: secondsAgo(7 * DAY) })

    expect(result).toEqual({ updates: [], cleared: false, more: false })
    expect(await messageIds(chat.id)).toEqual([1])
    expect(await chatUpdates(chat.id)).toHaveLength(0)
  })

  test("a second server that picked the same chat does nothing once it is cleared", async () => {
    const { userA, chat } = await createDm("auto-delete-second-server")
    await db.update(schema.chats).set({ autoDeletePeriod: DAY }).where(eq(schema.chats.id, chat.id))
    await insertMessage({ chatId: chat.id, messageId: 1, fromId: userA.id, date: secondsAgo(DAY + AUTO_DELETE_SLACK_SECONDS + 60) })
    const picked = await chatRow(chat.id)
    const dueBefore = secondsAgo(DAY + AUTO_DELETE_SLACK_SECONDS)

    expect((await clearExpiredChatHistory({ chat: picked!, period: DAY, cutoffDate: secondsAgo(DAY), dueBefore })).cleared).toBe(true)
    // Aged past the period since the first clear, but not past the slack.
    await insertMessage({ chatId: chat.id, messageId: 2, fromId: userA.id, date: secondsAgo(DAY + 60) })
    const second = await clearExpiredChatHistory({ chat: picked!, period: DAY, cutoffDate: secondsAgo(DAY), dueBefore })

    expect(second.cleared).toBe(false)
    expect(await messageIds(chat.id)).toEqual([2])
    expect(await chatUpdates(chat.id)).toHaveLength(1)
  })

  test("clears a long backlog a capped pass at a time, oldest first", async () => {
    const { userA, chat } = await createDm("auto-delete-backlog")
    await db.update(schema.chats).set({ autoDeletePeriod: DAY }).where(eq(schema.chats.id, chat.id))
    for (let id = 1; id <= 5; id += 1) {
      await insertMessage({ chatId: chat.id, messageId: id, fromId: userA.id, date: secondsAgo(30 * DAY - id * 60) })
    }
    await insertMessage({ chatId: chat.id, messageId: 6, fromId: userA.id, date: secondsAgo(HOUR) })
    const picked = await chatRow(chat.id)

    const first = await clearExpiredChatHistory({ chat: picked!, period: DAY, cutoffDate: secondsAgo(DAY), maxMessages: 2 })
    expect(first).toMatchObject({ cleared: true, more: true })
    expect(await messageIds(chat.id)).toEqual([3, 4, 5, 6])

    const sweep = await sweepAutoDelete({ messagesPerPass: 2 })
    expect(sweep).toMatchObject({ clearedChats: 1, failedChats: 0, passes: 2 })
    expect(await messageIds(chat.id)).toEqual([6])
    // Each pass is its own clear update, its before date moving forward.
    const befores = (await chatUpdates(chat.id)).flatMap((update) =>
      update?.oneofKind === "clearChatHistory" ? [Number(update.clearChatHistory.beforeDate)] : [],
    )
    expect(befores).toHaveLength(3)
    expect([...befores].sort((a, b) => a - b)).toEqual(befores)
  })

  test("only ends Grid transcription runs whose anchor it deletes", async () => {
    const space = await testUtils.createSpace("auto-delete-grid")
    if (!space) throw new Error("Space not created")
    const owner = await testUtils.createUser("auto-delete-grid-owner@example.com")
    await db.insert(schema.members).values({ spaceId: space.id, userId: owner.id, role: "owner", canAccessPublicChats: true })
    const thread = await testUtils.createChat(space.id, "Meetings", "thread", false, owner.id)
    if (!thread) throw new Error("Thread not created")
    await db.update(schema.chats).set({ autoDeletePeriod: DAY }).where(eq(schema.chats.id, thread.id))
    await insertMessage({ chatId: thread.id, messageId: 1, fromId: owner.id, date: secondsAgo(10 * DAY) })
    await insertMessage({ chatId: thread.id, messageId: 2, fromId: owner.id, date: secondsAgo(60) })

    const run = (anchorId: number, n: number) => ({
      sourceRoomId: 9_000 + n,
      spaceId: space.id,
      roomChatId: 9_100 + n,
      transcriptChatId: 9_200 + n,
      destinationParentChatId: thread.id,
      originalAnchorId: anchorId,
      actorUserId: owner.id,
      requestId: randomUUID(),
      model: "test",
      state: "active",
      generation: 1,
      providerTarget: "test",
      expiresAt: new Date(Date.now() + HOUR * 1000),
    })
    const [expired, live] = await db
      .insert(schema.gridTranscriptionRuns)
      .values([run(1, 1), run(2, 2)])
      .returning({ id: schema.gridTranscriptionRuns.id })

    expect((await sweepAutoDelete()).clearedChats).toBe(1)
    const states = new Map(
      (await db.select().from(schema.gridTranscriptionRuns)).map((row) => [row.id, row]),
    )
    expect(states.get(expired!.id)).toMatchObject({ state: "interrupted", interruptionReason: "history_cleared" })
    expect(states.get(live!.id)).toMatchObject({ state: "active", interruptionReason: null })
  })
})
