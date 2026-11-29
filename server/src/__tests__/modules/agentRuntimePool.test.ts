import { afterAll, beforeAll, expect, test } from "bun:test"
import { eq } from "drizzle-orm"
import { AgentParticipationMode, AgentRuntimeStatus, AgentSessionProvider } from "@inline-chat/protocol/core"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"
import { db, queryPoolCapacity } from "@in/server/db"
import { UpdatesModel } from "@in/server/db/models/updates"
import { agentParticipations, updates, users } from "@in/server/db/schema"
import { UpdateBucket } from "@in/server/db/schema/updates"
import { reportAgentRuntime, stopAgentRuntimeSweeper } from "@in/server/modules/agents/runtime"

const previousPoolMax = process.env["INLINE_DATABASE_QUERY_POOL_MAX"]
beforeAll(() => { process.env["INLINE_DATABASE_QUERY_POOL_MAX"] = "1" })
setupTestLifecycle()
afterAll(async () => {
  await stopAgentRuntimeSweeper()
  if (previousPoolMax === undefined) delete process.env["INLINE_DATABASE_QUERY_POOL_MAX"]
  else process.env["INLINE_DATABASE_QUERY_POOL_MAX"] = previousPoolMax
})

test("a heartbeat publishes to its owner, DM peer and thread member on a single connection", async () => {
  expect(queryPoolCapacity()).toBe(1)
  const owner = await testUtils.createUser("owner@example.test")
  const bot = await testUtils.createUser("bot@example.test")
  const peer = await testUtils.createUser("peer@example.test")
  const member = await testUtils.createUser("member@example.test")
  await db.update(users).set({ bot: true, botCreatorId: owner.id }).where(eq(users.id, bot.id))
  const dm = await testUtils.createPrivateChat(bot, peer)
  const thread = await testUtils.createChat(null, "Agent work", "thread", false, owner.id)
  if (!dm || !thread) throw new Error("Missing agent chats")
  await testUtils.addParticipant(thread.id, member.id)
  await db.insert(agentParticipations).values([dm, thread].map(chat => ({
    chatId: chat.id, botUserId: bot.id, mode: AgentParticipationMode.ACTIVE,
  })))

  const report = { provider: AgentSessionProvider.CODEX, status: AgentRuntimeStatus.ONLINE, executablePath: "/test/codex" }
  const result = await reportAgentRuntime(report, bot.id)
  expect(result.runtime?.status).toBe(AgentRuntimeStatus.ONLINE)
  await reportAgentRuntime(report, bot.id)

  const rows = await db.select().from(updates).where(eq(updates.bucket, UpdateBucket.User)).orderBy(updates.entityId)
  const deliveries = rows.map(row => {
    const update = UpdatesModel.decrypt(row).payload.update
    if (update.oneofKind !== "userAgentRuntime") throw new Error("Expected a runtime update")
    return [row.entityId, update.userAgentRuntime.runtime?.status, update.userAgentRuntime.runtime?.executablePath]
  })
  expect(deliveries).toEqual([
    [owner.id, AgentRuntimeStatus.ONLINE, report.executablePath],
    [peer.id, AgentRuntimeStatus.ONLINE, undefined],
    [member.id, AgentRuntimeStatus.ONLINE, undefined],
  ])
}, 25_000)
