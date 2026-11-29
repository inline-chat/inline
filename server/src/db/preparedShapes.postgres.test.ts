import { expect, test } from "bun:test"
import postgres from "postgres"
import { drizzle } from "drizzle-orm/postgres-js"
import { setupTestLifecycle, testUtils } from "../__tests__/setup"
import { db } from "@in/server/db"
import * as schema from "./schema"
import { relations } from "./relations"
import type { Transaction } from "./types"
import { accessQueryComment } from "./databaseDiagnostics"
import { MAX_PREPARED_QUERY_SHAPES, MAX_REGISTERED_PREPARED_SHAPES, padIdList, prepareQueries, preparedShape } from "./preparedQueries"
import { MessageModel } from "./models/messages"
import { getCurrentSpaceMembership } from "@in/server/modules/authorization/spaceMembershipLifecycle"
import { hasDirectParticipantGrant } from "@in/server/modules/authorization/threadAccess"
import { getEffectiveChatAccessUserIds } from "@in/server/modules/authorization/chatAccessProjection"
import { getUserIdFromToken } from "@in/server/modules/auth/sessionAuthentication"

setupTestLifecycle()

/** One application-shaped connection under the default policy and plan cache. */
async function withAccessClient(run: (client: postgres.Sql, query: Transaction) => Promise<void>) {
  const client = postgres(process.env["DATABASE_URL"]!, { max: 1, ssl: false, connection: { plan_cache_mode: "auto" } })
  prepareQueries(client)
  try {
    await run(client, drizzle(client, { schema, relations }) as unknown as Transaction)
  } finally {
    await client.end()
  }
}

const retained = async (client: postgres.Sql, needle: string) =>
  await client`select statement, generic_plans, custom_plans from pg_prepared_statements where strpos(statement, ${needle}) > 0`

test("id lists pad to bounded lengths by repeating the last id", () => {
  expect(padIdList([])).toEqual([])
  expect(padIdList([7])).toEqual([7])
  expect(padIdList([1, 2, 3, 4, 5])).toEqual([1, 2, 3, 4, 5, 5])
  expect(padIdList([1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n])).toHaveLength(12)
  const hundredOne = Array.from({ length: 101 }, (_, i) => i + 1)
  expect(padIdList(hundredOne)).toEqual(hundredOne)
  const lengths = new Set(Array.from({ length: 100 }, (_, i) => padIdList(Array.from({ length: i + 1 }, (_, j) => j)).length))
  expect(lengths.size).toBe(14)
})

test("hot authorization and history reads are prepared and reuse generic plans", async () => {
  const { space, users: [user, other] } = await testUtils.createSpaceWithMembers("Prepared", ["p1@example.com", "p2@example.com"])
  const thread = await testUtils.createChat(space.id, "Private thread", "thread", false, user.id)
  await testUtils.addParticipant(thread!.id, user.id)
  for (let messageId = 1; messageId <= 5; messageId++) {
    await testUtils.createTestMessage({ messageId, chatId: thread!.id, fromId: user.id, text: `m${messageId}` })
  }

  await withAccessClient(async (client, query) => {
    for (let run = 0; run < 8; run++) {
      expect((await getCurrentSpaceMembership(space.id, other.id, query))?.userId).toBe(other.id)
      expect(await hasDirectParticipantGrant(thread!.id, user.id, query)).toBe(true)
      expect(await hasDirectParticipantGrant(thread!.id, other.id, query)).toBe(false)
      const access = await getEffectiveChatAccessUserIds(query, [thread!.id], { userIds: [user.id, other.id], source: "thread.badges" })
      expect([...access.get(thread!.id)!]).toEqual([user.id])
      const page = await MessageModel.getMessages({} as never, {
        chatId: thread!.id, currentUserId: user.id, limit: 3, tx: query,
      })
      expect(page.map((message) => message.messageId)).toEqual([5, 4, 3])
    }

    for (const needle of ['from "members"', 'from "chat_participants"', "source='thread.badges'", 'from "messages" "messages"', 'from "message_attachments"', 'from "agent_session_messages"']) {
      const rows = await retained(client, needle)
      expect(rows.length).toBeGreaterThan(0)
      // Every binding reuses one plan once the cache has observed enough custom plans.
      expect(rows.some((row) => Number(row["generic_plans"]) > 0)).toBe(true)
    }
  })
})

test("the session lookup issues exactly the registered text", async () => {
  const user = await testUtils.createUser("session-shape@example.com")
  const { token } = await testUtils.createSessionForUser(user.id)
  const options = db.$client.options
  const previous = options.debug
  const texts: string[] = []
  options.debug = (_connection, text) => { texts.push(text) }
  try {
    expect((await getUserIdFromToken(token)).userId).toBe(user.id)
  } finally {
    options.debug = previous
  }
  const lookup = texts.find((text) => text.includes('from "sessions"'))
  expect(lookup).toBeDefined()
  await withAccessClient(async (client) => {
    for (let run = 0; run < 3; run++) await client.unsafe(lookup!, ["missing", 1])
    expect(await retained(client, 'from "sessions"')).toHaveLength(1)
  })
})

test("registered statements keep reserved capacity after access lengths fill their share", async () => {
  await withAccessClient(async (client) => {
    for (let i = 0; i < MAX_PREPARED_QUERY_SHAPES; i++) {
      await client.unsafe(`select $1::int + ${i} as access_fill ${accessQueryComment("repair.chat")}`, [1])
    }
    expect(await retained(client, "access_fill")).toHaveLength(MAX_PREPARED_QUERY_SHAPES - MAX_REGISTERED_PREPARED_SHAPES)
    const text = "select $1::int as registered_reserve"
    preparedShape("test.registered.reserve", { toSQL: () => ({ sql: text }) })
    await client.unsafe(text, [1])
    expect(await retained(client, "registered_reserve")).toHaveLength(1)
  })
})
