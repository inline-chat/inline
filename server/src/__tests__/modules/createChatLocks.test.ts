import { describe, expect, test } from "bun:test"
import { eq, inArray, sql } from "drizzle-orm"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import { createChat } from "@in/server/functions/messages.createChat"
import { setupTestLifecycle, testUtils } from "../setup"

setupTestLifecycle()

const people = (count: number) =>
  Promise.all(Array.from({ length: count }, (_, index) => testUtils.createUser(`thread-person-${index}@example.test`)))

const createThread = (creatorId: number, participantIds: number[], reservedChatId?: number) =>
  createChat(
    {
      title: "Thread",
      participants: participantIds.map((id) => ({ userId: BigInt(id) })),
      ...(reservedChatId === undefined ? {} : { reservedChatId: BigInt(reservedChatId) }),
    },
    { currentUserId: creatorId, currentSessionId: 1 },
  )

const waitingForLocks = async (): Promise<number> => {
  const [row] = await db.execute<{ count: number }>(sql`
    select count(*)::int as count from pg_stat_activity
    where datname = current_database() and wait_event_type = 'Lock'
  `)
  return row!.count
}

/** Starts both calls and lets neither add its people before the other has its number or waits for it. */
const together = async <T>(start: () => Promise<T>[]) => {
  let running!: Promise<PromiseSettledResult<Awaited<T>>[]>
  await db.transaction(async (tx) => {
    await tx.execute(sql`lock table chat_participants in share mode`)
    const calls = start()
    running = Promise.allSettled(calls)
    for (const deadline = Date.now() + 5_000; (await waitingForLocks()) < calls.length;) {
      if (Date.now() > deadline) throw new Error("The calls never met")
      await Bun.sleep(5)
    }
  })
  return running
}

describe("creating home threads with people in common", () => {
  for (const reserved of [false, true]) {
    test(`two people create a thread with each other at once${reserved ? ", with reserved ids" : ""}`, async () => {
      const [a, b] = await people(2)
      const ids = reserved ? [800_001, 800_002] : []
      if (reserved) {
        await db.insert(S.chatIdReservations).values([a!, b!].map((user, index) => ({
          chatId: ids[index]!, userId: user.id, expiresAt: new Date(Date.now() + 60_000),
        })))
      }

      const results = await together(() => [
        createThread(a!.id, [a!.id, b!.id], ids[0]),
        createThread(b!.id, [a!.id, b!.id], ids[1]),
      ])

      expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"])
      const threads = await db.select().from(S.chats).where(inArray(S.chats.createdBy, [a!.id, b!.id]))
      expect(threads).toHaveLength(2)
      expect(new Map(threads.map(({ createdBy, threadNumber }) => [createdBy, threadNumber])))
        .toEqual(new Map([[a!.id, 1], [b!.id, 1]]))
    })
  }

  test("numbers each person's threads and updates without gaps", async () => {
    const users = await people(3)
    const ids = users.map((user) => user.id)
    const each = 8

    await Promise.all(ids.flatMap((id) => Array.from({ length: each }, () => createThread(id, ids))))

    const inOrder = (count: number) => Array.from({ length: count }, (_, index) => index + 1)
    for (const id of ids) {
      const threads = await db.select({ number: S.chats.threadNumber }).from(S.chats).where(eq(S.chats.createdBy, id))
      expect(threads.map(({ number }) => number!).sort((x, y) => x - y)).toEqual(inOrder(each))
      const updates = await db.select({ seq: S.updates.seq }).from(S.updates)
        .where(sql`${S.updates.bucket} = ${S.UpdateBucket.User} and ${S.updates.entityId} = ${id}`)
      expect(updates.map(({ seq }) => seq).sort((x, y) => x - y)).toEqual(inOrder(each * (ids.length - 1)))
    }
  })
})
