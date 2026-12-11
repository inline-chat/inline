import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { and, asc, eq, inArray } from "drizzle-orm"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import type { Update } from "@inline-chat/protocol/core"
import { DialogsModel } from "@in/server/db/models/dialogs"
import { UpdatesModel } from "@in/server/db/models/updates"
import { waitForPostCommitHooks } from "@in/server/db/commitHooks"
import { encryptMessage } from "@in/server/modules/encryption/encryptMessage"
import * as durable from "@in/server/modules/internalMessaging/durable"
import { emitChatListOpenUpdates } from "@in/server/modules/subthreads"
import { UserBucketUpdates } from "@in/server/modules/updates/userBucketUpdates"
import type { ServerUpdate } from "@in/server/protocol/server"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { RealtimeUpdates } from "@in/server/realtime/message"
import { measureOperation } from "../performance/measure"
import { setupTestLifecycle } from "../setup"

setupTestLifecycle()
afterEach(async () => {
  await waitForPostCommitHooks()
  mock.restore()
})

const archived = (chatId: number): ServerUpdate["update"] => ({
  oneofKind: "userDialogArchived",
  userDialogArchived: { peerId: { type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } } }, archived: true },
})

async function journal(userId: number, seq: number, date = new Date()) {
  const record = UpdatesModel.build({ seq, date: encodeDateStrict(date), update: archived(seq) })
  await db.insert(S.updates).values({ bucket: S.UpdateBucket.User, entityId: userId, seq, payload: record.encrypted, date })
}

/** Five owners covering every allocator starting point: fresh, a pre-counter
 * user with journal rows, a counter behind its journal, an exact counter, and
 * a last update date ahead of the database clock. */
async function owners(tag: string) {
  const rows = await db.insert(S.users).values(Array.from({ length: 5 }, (_, index) => ({
    email: `enqueue-batch-${tag}-${index}@example.test`,
  }))).returning()
  const [fresh, legacy, stale, exact, future] = rows as [S.DbUser, S.DbUser, S.DbUser, S.DbUser, S.DbUser]
  await journal(legacy.id, 5)
  await journal(legacy.id, 9)
  await db.update(S.users).set({ updateSeq: null }).where(eq(S.users.id, legacy.id))
  await journal(stale.id, 7)
  await db.update(S.users).set({ updateSeq: 3 }).where(eq(S.users.id, stale.id))
  await journal(exact.id, 12)
  await db.update(S.users).set({ updateSeq: 12 }).where(eq(S.users.id, exact.id))
  const ahead = new Date(Date.now() + 3_600_000)
  await db.update(S.users).set({ lastUpdateDate: ahead }).where(eq(S.users.id, future.id))
  return { rows: [fresh, legacy, stale, exact, future], ahead }
}

/** Callers pass owners in any order and repeat owners; slot i of the input. */
const pattern = [4, 1, 0, 1, 3, 2, 4, 1, 0, 2]
const inputsFor = (rows: S.DbUser[]) => pattern.map((slot, index) => ({ userId: rows[slot]!.id, update: archived(1000 + index) }))

/** The allocation enqueueMany made before batching: one enqueue per input, owners ascending, caller order per owner. */
async function sequentialReference(inputs: ReturnType<typeof inputsFor>) {
  const order = inputs.map((input, index) => ({ input, index })).sort((a, b) => a.input.userId - b.input.userId || a.index - b.index)
  return await db.transaction(async (tx) => {
    const results = new Array<{ seq: number; date: Date }>(inputs.length)
    for (const { input, index } of order) results[index] = await UserBucketUpdates.enqueue(input, { tx })
    return results
  })
}

async function journalBySlot(rows: S.DbUser[]) {
  return await Promise.all(rows.map(async (user) => {
    const entries = await db.select().from(S.updates)
      .where(and(eq(S.updates.bucket, S.UpdateBucket.User), eq(S.updates.entityId, user.id)))
      .orderBy(asc(S.updates.seq))
    const [owner] = await db.select().from(S.users).where(eq(S.users.id, user.id))
    return {
      updateSeq: owner?.updateSeq,
      entries: entries.map((entry) => {
        const payload = UpdatesModel.decrypt(entry).payload
        // The payload carries the same date the row stores.
        expect(payload.date).toBe(encodeDateStrict(entry.date))
        expect(payload.seq).toBe(entry.seq)
        return { seq: entry.seq, update: payload.update, date: entry.date }
      }),
    }
  }))
}

describe("batched user bucket enqueue", () => {
  test("allocates the same seqs, payloads and per-owner order as one enqueue per update", async () => {
    const batched = await owners("batched")
    const reference = await owners("reference")
    const batchedInputs = inputsFor(batched.rows)
    const referenceInputs = inputsFor(reference.rows)

    const batchedResults = await UserBucketUpdates.enqueueMany(batchedInputs)
    const referenceResults = await sequentialReference(referenceInputs)

    // Same seq for every caller slot, in caller order.
    expect(batchedResults.map((result) => result.seq)).toEqual(referenceResults.map((result) => result.seq))
    expect(batchedResults.map((result) => result.seq)).toEqual([1, 10, 1, 11, 13, 8, 2, 12, 2, 9])

    const strip = (state: Awaited<ReturnType<typeof journalBySlot>>) => state.map((owner) => ({
      updateSeq: owner.updateSeq,
      entries: owner.entries.map(({ seq, update }) => ({ seq, update })),
    }))
    const batchedState = await journalBySlot(batched.rows)
    const referenceState = await journalBySlot(reference.rows)
    // Payloads reference input indices, not owner ids, so the two runs compare directly.
    expect(strip(batchedState)).toEqual(strip(referenceState))

    for (const [slot, owner] of batchedState.entries()) {
      const dates = owner.entries.map((entry) => entry.date.getTime())
      expect(dates).toEqual([...dates].sort((a, b) => a - b))
      const [row] = await db.select().from(S.users).where(eq(S.users.id, batched.rows[slot]!.id))
      expect(row?.lastUpdateDate?.getTime()).toBe(dates.at(-1))
    }
    // An owner whose last date is ahead keeps it instead of moving back.
    expect(batchedResults[0]!.date.getTime()).toBe(batched.ahead.getTime())
    for (const [index, result] of batchedResults.entries()) {
      const owner = batchedState[pattern[index]!]!
      expect(owner.entries.find((entry) => entry.seq === result.seq)?.date.getTime()).toBe(result.date.getTime())
    }
  })

  test("publishes one frontier per owner after commit, keeping a shared sender only", async () => {
    const { rows } = await owners("frontier")
    const published: Parameters<typeof durable.publishDurableReference>[0][] = []
    spyOn(durable, "publishDurableReference").mockImplementation((input) => {
      published.push(input)
    })
    await db.transaction(async (tx) => {
      await UserBucketUpdates.enqueueMany(inputsFor(rows), { tx, senderUserId: rows[0]!.id, excludeSessionId: 7 })
      expect(published).toEqual([])
    })
    await waitForPostCommitHooks()
    const frontiers = new Map([[rows[0]!.id, 2], [rows[1]!.id, 12], [rows[2]!.id, 9], [rows[3]!.id, 13], [rows[4]!.id, 2]])
    expect(published.sort((a, b) => (a.bucket.kind === "user" && b.bucket.kind === "user" ? a.bucket.userId - b.bucket.userId : 0)))
      .toEqual([...frontiers].sort(([a], [b]) => a - b).map(([userId, frontier]) => ({
        bucket: { kind: "user", userId }, frontier, senderUserId: rows[0]!.id, excludeSessionId: 7,
      })))
  })

  test("records each owner's highest seq in the recent bucket index in distributed mode", async () => {
    const { rows } = await owners("recent")
    const previous = process.env["INLINE_REALTIME_DISTRIBUTED"]
    process.env["INLINE_REALTIME_DISTRIBUTED"] = "1"
    try {
      spyOn(durable, "publishDurableReference").mockImplementation(() => {})
      await UserBucketUpdates.enqueueMany(inputsFor(rows))
    } finally {
      if (previous === undefined) delete process.env["INLINE_REALTIME_DISTRIBUTED"]
      else process.env["INLINE_REALTIME_DISTRIBUTED"] = previous
    }
    const recent = await db.select().from(S.recentRealtimeBuckets)
      .where(and(eq(S.recentRealtimeBuckets.bucket, S.UpdateBucket.User), inArray(S.recentRealtimeBuckets.entityId, rows.map((row) => row.id))))
    expect(new Map(recent.map((row) => [row.entityId, row.seq]))).toEqual(
      new Map([[rows[0]!.id, 2], [rows[1]!.id, 12], [rows[2]!.id, 9], [rows[3]!.id, 13], [rows[4]!.id, 2]]),
    )
  })

  test("concurrent overlapping batches and single enqueues neither deadlock nor reuse a seq", async () => {
    const users = await db.insert(S.users).values(Array.from({ length: 30 }, (_, index) => ({
      email: `enqueue-concurrent-${index}@example.test`,
    }))).returning()
    const forward = users.map((user) => ({ userId: user.id, update: archived(1) }))
    await Promise.all([
      UserBucketUpdates.enqueueMany(forward),
      UserBucketUpdates.enqueueMany([...forward].reverse()),
      UserBucketUpdates.enqueueMany(forward.filter((_, index) => index % 2 === 0)),
      ...users.slice(0, 10).map((user) => UserBucketUpdates.enqueue({ userId: user.id, update: archived(2) })),
    ])
    for (const [index, user] of users.entries()) {
      const seqs = (await db.select({ seq: S.updates.seq }).from(S.updates)
        .where(and(eq(S.updates.bucket, S.UpdateBucket.User), eq(S.updates.entityId, user.id)))
        .orderBy(asc(S.updates.seq))).map((row) => row.seq)
      const expected = 2 + (index % 2 === 0 ? 1 : 0) + (index < 10 ? 1 : 0)
      expect(seqs).toEqual(Array.from({ length: expected }, (_, i) => i + 1))
    }
  })

  test("a missing owner fails the whole batch and writes nothing", async () => {
    const { rows } = await owners("missing")
    await expect(UserBucketUpdates.enqueueMany([
      { userId: rows[0]!.id, update: archived(1) },
      { userId: 999_999_999, update: archived(2) },
    ])).rejects.toThrow()
    const written = await db.select().from(S.updates).where(eq(S.updates.entityId, rows[0]!.id))
    expect(written).toHaveLength(0)
  })

  test("runs a constant number of statements regardless of owner count", async () => {
    const counts: number[] = []
    for (const size of [3, 80]) {
      const users = await db.insert(S.users).values(Array.from({ length: size }, (_, index) => ({
        email: `enqueue-constant-${size}-${index}@example.test`,
      }))).returning()
      const sample = await measureOperation(db.$client.options, async () => {
        await UserBucketUpdates.enqueueMany(users.flatMap((user) => [
          { userId: user.id, update: archived(1) },
          { userId: user.id, update: archived(2) },
        ]))
      }, async () => {})
      counts.push(sample.sql.commands)
    }
    expect(counts[1]).toBe(counts[0])
  })
})

async function threadFixture(members: number) {
  const users = await db.insert(S.users).values(Array.from({ length: members + 1 }, (_, index) => ({
    email: `chat-open-fanout-${members}-${index}@example.test`,
  }))).returning()
  const author = users[0]!
  const [space] = await db.insert(S.spaces).values({ name: `Chat open ${members}` }).returning()
  if (!space) throw new Error("Expected space")
  await db.insert(S.members).values(users.map((user) => ({
    userId: user.id, spaceId: space.id, role: "member" as const, canAccessPublicChats: true,
  })))
  const [created] = await db.insert(S.chats).values({
    type: "thread", spaceId: space.id, publicThread: true, title: "Thread", isUntitled: false,
  }).returning()
  if (!created) throw new Error("Expected chat")
  await db.insert(S.messages).values([1, 2, 3, 4].map((messageId) => {
    const text = encryptMessage(`Message ${messageId}`)
    // Message 3 is from the second user, so that user's own count excludes it.
    return { chatId: created.id, fromId: messageId === 3 ? users[1]!.id : author.id, messageId, textEncrypted: text.encrypted, textIv: text.iv, textTag: text.authTag }
  }))
  const [chat] = await db.update(S.chats).set({ lastMsgId: 4, messageIdCounter: 4 }).where(eq(S.chats.id, created.id)).returning()
  if (!chat) throw new Error("Expected chat")
  // Members vary in read state, unread marks and chat list visibility.
  await db.insert(S.dialogs).values(users.map((user, index) => ({
    userId: user.id, chatId: chat.id, spaceId: space.id, open: true, order: "a0",
    readInboxMaxId: [0, 2, 4, 1][index % 4],
    unreadMark: index % 5 === 3,
    chatListHidden: index % 7 === 6,
  })))
  // Some owners already have journal entries, so seqs differ per user.
  for (const user of users.filter((_, index) => index % 3 === 1)) await journal(user.id, 4)
  await db.update(S.users).set({ updateSeq: 4 }).where(inArray(S.users.id, users.filter((_, index) => index % 3 === 1).map((user) => user.id)))
  const dialogs = await db.select().from(S.dialogs).where(eq(S.dialogs.chatId, chat.id))
  return { chat, users, dialogs }
}

describe("emitChatListOpenUpdates fanout", () => {
  test("gives every member the same chat open the single-user reads produce", async () => {
    const { chat, users, dialogs } = await threadFixture(14)
    const pushed = new Map<number, Update[]>()
    spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async (userId: number, updates: Update[]) => {
      pushed.set(userId, [...(pushed.get(userId) ?? []), ...updates])
    })
    spyOn(durable, "publishDurableReference").mockImplementation(() => {})

    await emitChatListOpenUpdates({ chat, dialogs })

    const visible = dialogs.filter((dialog) => !dialog.chatListHidden)
    expect(visible.length).toBeLessThan(dialogs.length)
    expect([...pushed.keys()].sort((a, b) => a - b)).toEqual(visible.map((dialog) => dialog.userId).sort((a, b) => a - b))
    const counts: number[] = []
    for (const dialog of visible) {
      const unreadCount = await DialogsModel.getUnreadCount(chat.id, dialog.userId)
      counts.push(unreadCount)
      const expected = {
        chat: (await Encoders.chatForUsers(chat, [dialog.userId])).get(dialog.userId),
        dialog: Encoders.dialog(dialog, { unreadCount }),
      }
      const entries = await db.select().from(S.updates)
        .where(and(eq(S.updates.bucket, S.UpdateBucket.User), eq(S.updates.entityId, dialog.userId)))
        .orderBy(asc(S.updates.seq))
      const persisted = entries.at(-1)!
      const priorSeq = users.findIndex((user) => user.id === dialog.userId) % 3 === 1 ? 4 : 0
      expect(persisted.seq).toBe(priorSeq + 1)
      const payload = UpdatesModel.decrypt(persisted).payload
      expect(payload.update).toEqual({ oneofKind: "userChatOpen", userChatOpen: expected })

      const live = pushed.get(dialog.userId)!
      expect(live).toHaveLength(1)
      expect(live[0]!.seq).toBe(persisted.seq)
      expect(live[0]!.date).toBe(encodeDateStrict(persisted.date))
      expect(live[0]!.update).toEqual({ oneofKind: "chatOpen", chatOpen: expected })
    }
    // Hidden dialogs get nothing; counts really vary per member.
    for (const dialog of dialogs.filter((row) => row.chatListHidden)) {
      expect(await db.select().from(S.updates).where(and(eq(S.updates.entityId, dialog.userId), eq(S.updates.seq, 1)))).toEqual([])
    }
    expect(new Set(counts).size).toBeGreaterThan(2)
  })

  test("runs a constant number of statements regardless of member count", async () => {
    spyOn(RealtimeUpdates, "pushToUser").mockImplementation(async () => {})
    spyOn(durable, "publishDurableReference").mockImplementation(() => {})
    const counts: number[] = []
    for (const members of [3, 60]) {
      const { chat, dialogs } = await threadFixture(members)
      const sample = await measureOperation(db.$client.options, async () => {
        await emitChatListOpenUpdates({ chat, dialogs })
      }, async () => {})
      counts.push(sample.sql.commands)
    }
    expect(counts[1]).toBe(counts[0])
  })
})
