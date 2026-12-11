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
import { ChatModel } from "./models/chats"
import { UsersModel } from "./models/users"
import { getChatAcknowledgements } from "./models/acknowledgements"
import { setDialogOpenForUsers } from "@in/server/modules/dialogOpen"
import { getMessageThreadProjectionsMap } from "@in/server/modules/subthreads"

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

test("hot point lookups run their registered text, prepared, and reuse generic plans", async () => {
  const { space, users: [user, other] } = await testUtils.createSpaceWithMembers("Hot lookups", ["h1@example.com", "h2@example.com"])
  const thread = await testUtils.createChat(space.id, "Thread", "thread", true, user.id)
  await testUtils.createTestMessage({ messageId: 1, chatId: thread!.id, fromId: user.id, text: "parent" })
  const dm = await testUtils.createPrivateChat(user, other)
  const context = { currentUserId: user.id }
  const chatPeer = { type: { oneofKind: "chat" as const, chat: { chatId: BigInt(thread!.id) } } }
  const userPeer = { type: { oneofKind: "user" as const, user: { userId: BigInt(other.id) } } }

  const options = db.$client.options
  const previous = options.debug
  const issued: { text: string; parameters: unknown[] }[] = []
  options.debug = (_connection, text, parameters) => { issued.push({ text, parameters: [...parameters] }) }
  try {
    expect((await ChatModel.getChatFromInputPeerUnchecked(chatPeer, context)).id).toBe(thread!.id)
    expect((await ChatModel.getChatFromInputPeerUnchecked(userPeer, context)).id).toBe(dm!.id)
    expect((await ChatModel.getChatFromPeer({ threadId: thread!.id }, context)).id).toBe(thread!.id)
    expect((await ChatModel.getChatFromPeer({ userId: other.id }, context)).id).toBe(dm!.id)
    expect(await UsersModel.getActiveUserIds([other.id, user.id, 999_999])).toEqual([other.id, user.id])
    expect((await getChatAcknowledgements([thread!.id])).size).toBe(0)
    await setDialogOpenForUsers({ chat: thread!, userIds: [user.id, other.id], open: true })
    await getMessageThreadProjectionsMap({ parentChatId: thread!.id, parentMessageIds: [1], userId: user.id })
  } finally {
    options.debug = previous
  }

  const needles = {
    chatById: /from "chats" where "chats"\."id" = \$1$/,
    privateChat: /from "chats" where \("chats"\."type" = \$1 and "chats"\."min_user_id" = \$2 and "chats"\."max_user_id" = \$3\)$/,
    activeUsers: /^select "id" from "users" where \("users"\."id" = any/,
    ownerLock: /for no key update$/,
    acknowledgements: /from "chat_acknowledgements" where "chat_acknowledgements"\."chat_id" in \(\$1\)/,
    replyThread: /where \("chats"\."parent_chat_id" = \$1 and "chats"\."parent_message_id" = \$2\)$/,
    placedSubthread: /from "subthread_parent_messages" .* where \("messages"\."chat_id" = \$1 and "messages"\."message_id" = \$2\)$/,
  }
  await withAccessClient(async (client) => {
    for (const [name, needle] of Object.entries(needles)) {
      const statement = issued.find(({ text }) => needle.test(text.replace(/\s+/g, " ").trim()))
      if (!statement) throw new Error(`Expected the ${name} lookup to run`)
      // Seven executions pass the five custom plans the plan cache observes first.
      for (let run = 0; run < 7; run++) await client.begin((tx) => tx.unsafe(statement.text, statement.parameters as never[]))
      const rows = await client`select statement, generic_plans from pg_prepared_statements where statement = ${statement.text}`
      expect({ name, prepared: rows.length }).toEqual({ name, prepared: 1 })
      expect({ name, generic: Number(rows[0]!["generic_plans"]) > 0 }).toEqual({ name, generic: true })
    }
  })
})
