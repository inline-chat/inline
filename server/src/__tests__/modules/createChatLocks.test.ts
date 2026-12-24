import { AgentGrantOperation } from "@inline-chat/protocol/core"
import { describe, expect, test } from "bun:test"
import { eq, inArray, sql } from "drizzle-orm"
import { db } from "@in/server/db"
import * as S from "@in/server/db/schema"
import { addChatParticipant } from "@in/server/functions/messages.addChatParticipant"
import { createChat } from "@in/server/functions/messages.createChat"
import { importAgentGrants, insertSystemGrants, setAgentGrant } from "@in/server/modules/agents/grants"
import { enqueueRuntimeChange } from "@in/server/modules/agents/runtime"
import { updateAgentSettings } from "@in/server/modules/agents/settings"
import { createUserGroup, updateUserGroup } from "@in/server/modules/userGroups"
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

const untilWaiting = async (count: number) => {
  for (const deadline = Date.now() + 5_000; (await waitingForLocks()) < count;) {
    if (Date.now() > deadline) throw new Error("The calls never met")
    await Bun.sleep(5)
  }
}

/** Starts both calls and lets neither add its people before the other has its number or waits for it. */
const together = async <T>(start: () => Promise<T>[]) => {
  let running!: Promise<PromiseSettledResult<Awaited<T>>[]>
  await db.transaction(async (tx) => {
    await tx.execute(sql`lock table chat_participants in share mode`)
    const calls = start()
    running = Promise.allSettled(calls)
    await untilWaiting(calls.length)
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

describe("creating a home thread while its people get other updates", () => {
  const LOW = 700_001
  const MIDDLE = 700_002
  const HIGH = 700_003
  const HIGHEST = 700_004

  /** An owner with the highest id of the three, their bot, and another person. */
  const ownerWithBot = async ({ bot, other }: { bot: number; other: number }) => {
    await db.insert(S.users).values([HIGH, other].map((id) => ({ id, email: `person-${id}@example.test` })))
    const [botUser] = await db.insert(S.users)
      .values({ id: bot, bot: true, botCreatorId: HIGH, firstName: "Bot" }).returning()
    const [runtime] = await db.insert(S.agentRuntimes)
      .values({ botUserId: bot, provider: 1, status: 1, lastSeenAt: new Date() }).returning()
    return { bot: botUser!, runtime: runtime! }
  }

  /** The thread and then the update wait for the person with the lowest id, and go on together. */
  const createThreadDuring = async (update: () => Promise<unknown>) => {
    let running!: Promise<PromiseSettledResult<unknown>[]>
    await db.transaction(async (tx) => {
      await tx.select({ id: S.users.id }).from(S.users).where(eq(S.users.id, LOW)).for("no key update")
      const thread = createThread(HIGH, [HIGH, LOW])
      running = Promise.allSettled([thread])
      await untilWaiting(1)
      running = Promise.allSettled([thread, update()])
      await untilWaiting(2)
    })
    expect((await running).map((result) => result.status)).toEqual(["fulfilled", "fulfilled"])
  }

  test("the owner changes their bot's settings", async () => {
    const { bot } = await ownerWithBot({ bot: LOW, other: MIDDLE })
    await createThreadDuring(() => updateAgentSettings({ botUserId: BigInt(bot.id), defaultOutputMode: 1 }, HIGH))
  })

  test("the owner changes the settings of a bot shared with the other person", async () => {
    const { bot } = await ownerWithBot({ bot: MIDDLE, other: LOW })
    await setAgentGrant({ botUserId: BigInt(bot.id), userId: BigInt(LOW), operations: [AgentGrantOperation.INVOKE] }, HIGH)
    await createThreadDuring(() => updateAgentSettings({ botUserId: BigInt(bot.id), defaultOutputMode: 1 }, HIGH))
  })

  test("the owner shares their bot", async () => {
    const { bot } = await ownerWithBot({ bot: LOW, other: MIDDLE })
    await createThreadDuring(() =>
      setAgentGrant({ botUserId: BigInt(bot.id), userId: BigInt(MIDDLE), operations: [AgentGrantOperation.INVOKE] }, HIGH))
  })

  test("the bot imports its access list", async () => {
    const { bot } = await ownerWithBot({ bot: MIDDLE, other: LOW })
    await createThreadDuring(() => importAgentGrants({ userIds: [BigInt(LOW)] }, bot.id))
  })

  test("several people get access to the bot at once", async () => {
    const { bot } = await ownerWithBot({ bot: MIDDLE, other: LOW })
    await db.insert(S.users).values({ id: HIGHEST, email: "person-highest@example.test" })
    const subjects = [HIGHEST, LOW].map((id) => ({ kind: "user" as const, id }))
    await createThreadDuring(() => db.transaction((tx) => insertSystemGrants(tx, bot, HIGH, subjects, 1)))
  })

  test("the bot's status changes", async () => {
    const { runtime } = await ownerWithBot({ bot: MIDDLE, other: LOW })
    await createThreadDuring(() => db.transaction((tx) => enqueueRuntimeChange(tx, runtime, HIGH, [LOW])))
  })

  test("one of them replaces the other in a group", async () => {
    await db.insert(S.users).values([LOW, MIDDLE, HIGH].map((id) => ({ id, email: `person-${id}@example.test` })))
    const space = await testUtils.createSpace("thread-lock-group")
    await db.insert(S.members).values([LOW, MIDDLE, HIGH].map((userId) => ({
      spaceId: space!.id, userId, role: userId === MIDDLE ? "owner" as const : "member" as const,
    })))
    const context = { currentUserId: MIDDLE, currentSessionId: 1 }
    const { group } = await createUserGroup({ spaceId: space!.id, name: "Support", userIds: [LOW] }, context)
    const chat = await testUtils.createChat(space!.id, "Private", "thread", false, MIDDLE)
    await testUtils.addParticipant(chat!.id, MIDDLE)
    await addChatParticipant({ chatId: chat!.id, groupId: Number(group.id) }, context)
    await createThreadDuring(() => updateUserGroup({ groupId: Number(group.id), name: "Support", userIds: [HIGH] }, context))
  })
})
