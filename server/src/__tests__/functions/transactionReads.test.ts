import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import {
  AgentGrantOperation,
  AgentRunState,
  AgentSessionProvider,
  AgentSessionState,
  type InputPeer,
} from "@inline-chat/protocol/core"
import { eq, inArray, sql, type SQL } from "drizzle-orm"
import { drizzle } from "drizzle-orm/postgres-js"
import postgres from "postgres"
import { db } from "@in/server/db"
import * as schema from "@in/server/db/schema"
import { addChatParticipant } from "@in/server/functions/messages.addChatParticipant"
import { removeChatParticipant } from "@in/server/functions/messages.removeChatParticipant"
import { addSpaceMember } from "@in/server/functions/space.addMember.shared"
import { setAgentGrant } from "@in/server/modules/agents/grants"
import { moveAgentSession } from "@in/server/modules/agentSessions/move"
import { connectAgentSession } from "@in/server/modules/agentSessions/service"
import { updateAgentSessionState } from "@in/server/modules/agentSessions/state"
import { createUserGroup } from "@in/server/modules/userGroups"
import { setupTestLifecycle, testUtils } from "../setup"

const three = [0, 1, 2] as const
const as = (user: { id: number }) => testUtils.functionContext({ userId: user.id })
const peer = (chatId: number): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: BigInt(chatId) } } })

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing fixture")
  return value
}

const person = (name: string) => testUtils.createUser(`${name}-${crypto.randomUUID()}@example.test`)

async function botOf(owner: schema.DbUser) {
  const user = await person("bot")
  const [bot] = await db.update(schema.users).set({ bot: true, botCreatorId: owner.id })
    .where(eq(schema.users.id, user.id)).returning()
  return present(bot)
}

async function thread(creator: schema.DbUser, options: { spaceId?: number; isPublic?: boolean; with?: schema.DbUser[] } = {}) {
  const chat = present(await testUtils.createChat(
    options.spaceId ?? null, `Thread ${crypto.randomUUID()}`, "thread", options.isPublic ?? false, creator.id,
  ))
  if (options.isPublic !== true) {
    for (const user of [creator, ...(options.with ?? [])]) await testUtils.addParticipant(chat.id, user.id)
  }
  return chat
}

async function spaceOf(...members: { user: schema.DbUser; role: "owner" | "admin" | "member" }[]) {
  const space = present(await testUtils.createSpace(`Space ${crypto.randomUUID()}`))
  if (members.length > 0) {
    await db.insert(schema.members).values(members.map(({ user, role }) => ({ spaceId: space.id, userId: user.id, role })))
  }
  return space
}

const participantsOf = async (chatId: number) =>
  (await db.select({ userId: schema.chatParticipants.userId }).from(schema.chatParticipants)
    .where(eq(schema.chatParticipants.chatId, chatId))).map((row) => row.userId)

describe("checks read in the caller's transaction", () => {
  const previous = process.env["INLINE_DATABASE_QUERY_POOL_MAX"]
  beforeAll(() => { process.env["INLINE_DATABASE_QUERY_POOL_MAX"] = "3" })
  setupTestLifecycle()

  let outside: postgres.Sql
  beforeEach(async () => {
    await outside?.end()
    outside = postgres(present(process.env["DATABASE_URL"]), { max: 2, onnotice: () => {} })
  })
  afterAll(async () => {
    await outside?.end()
    if (previous === undefined) delete process.env["INLINE_DATABASE_QUERY_POOL_MAX"]
    else process.env["INLINE_DATABASE_QUERY_POOL_MAX"] = previous
  })

  /** Starts three calls while their first rows are held, then lets them go on together. */
  async function together<T>(rows: SQL, call: (index: 0 | 1 | 2) => Promise<T>): Promise<T[]> {
    const watcher = drizzle(outside)
    let calls: Promise<PromiseSettledResult<T>[]> | undefined
    await drizzle(outside).transaction(async (tx) => {
      await tx.execute(rows)
      const [holder] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
      calls = Promise.allSettled(three.map(call))
      for (const deadline = Date.now() + 5_000; ;) {
        const [row] = await watcher.execute<{ waiting: number }>(sql`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and ${present(holder).pid} = any(pg_blocking_pids(pid))`)
        if (row?.waiting === 3) return
        if (Date.now() > deadline) throw new Error("The calls did not start together")
        await Bun.sleep(5)
      }
    })
    return (await present(calls)).map((result) => {
      if (result.status === "rejected") throw result.reason
      return result.value
    })
  }

  const chatRows = (chats: { id: number }[]) =>
    sql`select id from chats where id in ${chats.map((chat) => chat.id)} order by id for update`
  const userRows = (users: { id: number }[]) =>
    sql`select id from users where id in ${users.map((user) => user.id)} order by id for update`

  test("the creators of three public space threads each add a member", async () => {
    const fixtures = await Promise.all(three.map(async () => {
      const [creator, member] = [await person("creator"), await person("member")]
      const space = await spaceOf({ user: creator, role: "member" }, { user: member, role: "member" })
      return { creator, member, chat: await thread(creator, { spaceId: space.id, isPublic: true }) }
    }))
    await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
      const { creator, member, chat } = fixtures[index]!
      return addChatParticipant({ chatId: chat.id, userId: member.id }, as(creator))
    })
    for (const { member, chat } of fixtures) expect(await participantsOf(chat.id)).toEqual([member.id])
  })

  test("three people each add someone to a home thread", async () => {
    const fixtures = await Promise.all(three.map(async () => {
      const [creator, target] = [await person("creator"), await person("target")]
      return { creator, target, chat: await thread(creator) }
    }))
    await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
      const { creator, target, chat } = fixtures[index]!
      return addChatParticipant({ chatId: chat.id, userId: target.id }, as(creator))
    })
    for (const { target, chat } of fixtures) expect(await participantsOf(chat.id)).toContain(target.id)
  })

  const refused = (call: Promise<unknown>) => call.then(() => "allowed", (error) => error.message)
  for (const [place, message] of [["home", "Peer ID is invalid"], ["space", "Space ID is invalid"]] as const) {
    test(`people without access are refused in three ${place} threads`, async () => {
      const fixtures = await Promise.all(three.map(async (index) => {
        const [creator, member, outsider] = [await person("creator"), await person("member"), await person("outsider")]
        const space = await spaceOf({ user: creator, role: "admin" }, { user: member, role: "member" })
        const { group } = await createUserGroup(
          { spaceId: space.id, name: `Group ${index}`, userIds: [member.id] }, as(creator),
        )
        const chat = await thread(creator, place === "space" ? { spaceId: space.id } : {})
        return { member, outsider, groupId: Number(group.id), chat }
      }))
      for (const change of [addChatParticipant, removeChatParticipant]) {
        for (const target of ["person", "group"] as const) {
          const answers = await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
            const { member, outsider, groupId, chat } = fixtures[index]!
            return refused(change(
              { chatId: chat.id, ...(target === "person" ? { userId: member.id } : { groupId }) }, as(outsider),
            ))
          })
          expect(answers).toEqual([message, message, message])
        }
      }
    })
  }

  test("three bots each add someone to a home thread", async () => {
    const fixtures = await Promise.all(three.map(async () => {
      const [owner, target] = [await person("owner"), await person("target")]
      const bot = await botOf(owner)
      return { bot, target, chat: await thread(owner, { with: [bot] }) }
    }))
    await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
      const { bot, target, chat } = fixtures[index]!
      return addChatParticipant({ chatId: chat.id, userId: target.id }, as(bot))
    })
    for (const { target, chat } of fixtures) expect(await participantsOf(chat.id)).toContain(target.id)
  })

  test("three people each add a bot shared with their space or group", async () => {
    const fixtures = await Promise.all(three.map(async (index) => {
      const [owner, creator] = [await person("owner"), await person("creator")]
      const bot = await botOf(owner)
      const space = await spaceOf({ user: owner, role: "owner" }, { user: creator, role: "member" })
      const { group } = await createUserGroup(
        { spaceId: space.id, name: `Group ${index}`, userIds: [creator.id] }, as(owner),
      )
      await db.insert(schema.agentGrants).values({
        botUserId: bot.id,
        ...(index === 0 ? { subjectSpaceId: space.id } : { subjectGroupId: Number(group.id) }),
        operations: 1 << AgentGrantOperation.INVOKE,
        revision: 1n,
        grantedBy: owner.id,
      })
      return { bot, creator, chat: await thread(creator) }
    }))
    await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
      const { bot, creator, chat } = fixtures[index]!
      return addChatParticipant({ chatId: chat.id, userId: bot.id }, as(creator))
    })
    for (const { bot, chat } of fixtures) expect(await participantsOf(chat.id)).toContain(bot.id)
  })

  const groupThreads = () => Promise.all(three.map(async (index) => {
    const [creator, member] = [await person("creator"), await person("member")]
    const space = await spaceOf({ user: creator, role: "admin" }, { user: member, role: "member" })
    const { group } = await createUserGroup(
      { spaceId: space.id, name: `Group ${index}`, userIds: [member.id] }, as(creator),
    )
    return { creator, groupId: Number(group.id), chat: await thread(creator, { spaceId: space.id }) }
  }))

  const groupsOf = async (chatId: number) =>
    (await db.select({ groupId: schema.chatParticipantGroups.groupId }).from(schema.chatParticipantGroups)
      .where(eq(schema.chatParticipantGroups.chatId, chatId))).map((row) => row.groupId)

  test("three groups are added to space threads", async () => {
    const fixtures = await groupThreads()
    await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
      const { creator, groupId, chat } = fixtures[index]!
      return addChatParticipant({ chatId: chat.id, groupId }, as(creator))
    })
    for (const { groupId, chat } of fixtures) expect(await groupsOf(chat.id)).toEqual([groupId])
  })

  test("three groups are removed from space threads", async () => {
    const fixtures = await groupThreads()
    await db.insert(schema.chatParticipantGroups).values(fixtures.map(({ chat, groupId }) => ({ chatId: chat.id, groupId })))
    await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
      const { creator, groupId, chat } = fixtures[index]!
      return removeChatParticipant({ chatId: chat.id, groupId }, as(creator))
    })
    for (const { chat } of fixtures) expect(await groupsOf(chat.id)).toEqual([])
  })

  test("three people are removed from space threads", async () => {
    const fixtures = await Promise.all(three.map(async () => {
      const [creator, member] = [await person("creator"), await person("member")]
      const space = await spaceOf({ user: creator, role: "member" }, { user: member, role: "member" })
      return { creator, member, chat: await thread(creator, { spaceId: space.id, with: [member] }) }
    }))
    await together(chatRows(fixtures.map(({ chat }) => chat)), (index) => {
      const { creator, member, chat } = fixtures[index]!
      return removeChatParticipant({ chatId: chat.id, userId: member.id }, as(creator))
    })
    for (const { creator, chat } of fixtures) expect(await participantsOf(chat.id)).toEqual([creator.id])
  })

  test("three bots join three spaces through someone they are shared with", async () => {
    const fixtures = await Promise.all(three.map(async () => {
      const [owner, admin] = [await person("owner"), await person("admin")]
      const bot = await botOf(owner)
      await setAgentGrant({ botUserId: BigInt(bot.id), userId: BigInt(admin.id), operations: [AgentGrantOperation.INVOKE] }, owner.id)
      return { admin, bot, space: await spaceOf({ user: admin, role: "admin" }) }
    }))
    await together(userRows(fixtures.map(({ bot }) => bot)), (index) => {
      const { admin, bot, space } = fixtures[index]!
      return addSpaceMember({
        spaceId: space.id, actorUserId: admin.id, target: { kind: "userId", userId: bot.id }, admission: "manageMembers",
      })
    })
    const joined = await db.select({ userId: schema.members.userId }).from(schema.members)
      .where(inArray(schema.members.userId, fixtures.map(({ bot }) => bot.id)))
    expect(joined).toHaveLength(3)
  })

  const works = () => Promise.all(three.map(async () => {
    const owner = await person("owner")
    const bot = await botOf(owner)
    const source = await thread(owner, { with: [bot] })
    const target = await thread(owner, { with: [bot] })
    await db.update(schema.chats).set({ parentChatId: source.id }).where(eq(schema.chats.id, target.id))
    const status = await testUtils.createTestMessage({ chatId: source.id, messageId: 1, fromId: bot.id, text: "Working" })
    const { agentSession } = await connectAgentSession({
      peerId: peer(source.id), botUserId: BigInt(bot.id), provider: AgentSessionProvider.CODEX,
      instanceRef: "transaction-reads", sessionRef: crypto.randomUUID(), relation: 0,
    }, owner.id)
    const id = present(agentSession).id
    await db.update(schema.agentSessions).set({ statusMessageGlobalId: status.globalId }).where(eq(schema.agentSessions.id, id))
    return { bot, source, target, id }
  }))

  test("three works with a status message report their state", async () => {
    const fixtures = await works()
    const reported = await together(chatRows(fixtures.map(({ source }) => source)), (index) => {
      const { bot, id } = fixtures[index]!
      return updateAgentSessionState({
        agentSessionId: id, state: AgentSessionState.create({ runState: AgentRunState.WORKING, revision: 1n }),
      }, bot.id)
    })
    expect(reported.map(({ applied, agentSession }) => [applied, agentSession?.statusMessageId]))
      .toEqual(three.map(() => [true, 1n]))
  })

  test("three works with a status message move to a subthread", async () => {
    const fixtures = await works()
    const moved = await together(chatRows(fixtures.map(({ source }) => source)), (index) => {
      const { bot, id, target } = fixtures[index]!
      return moveAgentSession({ agentSessionId: id, destinationPeerId: peer(target.id) }, bot.id)
    })
    expect(moved.map((result) => result.moved)).toEqual([true, true, true])
    const stored = await db.select({ chatId: schema.agentSessions.chatId }).from(schema.agentSessions)
      .where(inArray(schema.agentSessions.id, fixtures.map(({ id }) => id)))
    expect(stored.map((row) => row.chatId).sort()).toEqual(fixtures.map(({ target }) => target.id).sort())
  })
})
