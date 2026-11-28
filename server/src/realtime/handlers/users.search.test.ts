import { describe, expect, test } from "bun:test"
import { db } from "@in/server/db"
import { chats, messages, spaces, users } from "@in/server/db/schema"
import { eq } from "drizzle-orm"
import { searchUsersHandler } from "@in/server/realtime/handlers/users.search"
import type { HandlerContext } from "@in/server/realtime/types"
import { setupTestLifecycle, testUtils } from "@in/server/__tests__/setup"

function context(userId: number): HandlerContext {
  return {
    userId,
    sessionId: 1,
    connectionId: "search-users-test",
    sendRaw: () => {},
    sendRpcReply: () => {},
  }
}

describe("searchUsersHandler", () => {
  setupTestLifecycle()

  test("returns bounded public username matches and excludes the caller", async () => {
    const viewer = await testUtils.createUser("rpc-search-viewer@example.com")
    await db.insert(users).values([
      { email: "rpc-search-one@example.com", username: "privacyone", firstName: "One", phoneNumber: "+12025550101" },
      { email: "rpc-search-two@example.com", username: "privacytwo", firstName: "Two", phoneNumber: "+12025550102" },
    ])

    const result = await searchUsersHandler({ query: "privacy", limit: 1 }, context(viewer.id))
    expect(result.users).toHaveLength(1)
    expect(result.users[0]?.min).toBe(true)
    expect(result.users[0]?.email).toBeUndefined()
    expect(result.users[0]?.phoneNumber).toBeUndefined()
    expect(result.users[0]?.pendingSetup).toBeUndefined()

    const self = await searchUsersHandler({ query: "rpc-search-viewer", limit: 20 }, context(viewer.id))
    expect(self.users.map((user) => user.id)).not.toContain(BigInt(viewer.id))
  })

  test("does not remotely search email or phone input", async () => {
    const viewer = await testUtils.createUser("rpc-search-private-input@example.com")
    expect((await searchUsersHandler({ query: "person@example.com", limit: 20 }, context(viewer.id))).users).toEqual([])
    expect((await searchUsersHandler({ query: "+12025550123", limit: 20 }, context(viewer.id))).users).toEqual([])
  })

  test("does not expose pending invited identities", async () => {
    const viewer = await testUtils.createUser("rpc-search-pending-viewer@example.com")
    await db.insert(users).values({
      email: "rpc-search-pending@example.com",
      username: "pending-hidden-user",
      pendingSetup: true,
    })

    const result = await searchUsersHandler({ query: "pending-hidden", limit: 20 }, context(viewer.id))
    expect(result.users).toEqual([])
  })

  test("does not return users who disabled global search visibility", async () => {
    const viewer = await testUtils.createUser("rpc-search-private-viewer@example.com")
    await db.insert(users).values({
      email: "rpc-search-private-user@example.com",
      username: "globally-hidden-user",
      pendingSetup: false,
      appearInGlobalSearch: false,
    })

    const result = await searchUsersHandler({ query: "globally-hidden", limit: 20 }, context(viewer.id))
    expect(result.users).toEqual([])
  })

  test("finds coworkers by name even with global search visibility off", async () => {
    const { space, users: [viewer, coworker] } = await testUtils.createSpaceWithMembers("Search Space", [
      "rpc-search-cowork-viewer@example.com",
      "rpc-search-coworker@example.com",
    ])
    await db
      .update(users)
      .set({ firstName: "Zelda", lastName: "Quill", username: "zq-hidden", appearInGlobalSearch: false })
      .where(eq(users.id, coworker.id))
    await db.insert(users).values({
      email: "rpc-search-stranger@example.com",
      firstName: "Zelda",
      lastName: "Stranger",
      username: "zelda-stranger-hidden",
      appearInGlobalSearch: false,
    })

    const byName = await searchUsersHandler({ query: "zelda", limit: 20 }, context(viewer.id))
    expect(byName.users.map((user) => user.id)).toEqual([BigInt(coworker.id)])

    const byUsername = await searchUsersHandler({ query: "zq-hid", limit: 20 }, context(viewer.id))
    expect(byUsername.users.map((user) => user.id)).toEqual([BigInt(coworker.id)])

    await db.update(spaces).set({ deleted: new Date() }).where(eq(spaces.id, space.id))
    expect((await searchUsersHandler({ query: "zelda", limit: 20 }, context(viewer.id))).users).toEqual([])
  })

  test("finds DM partners by name even with global search visibility off", async () => {
    const viewer = await testUtils.createUser("rpc-search-dm-viewer@example.com")
    const partner = await testUtils.createUser("rpc-search-dm-partner@example.com")
    await db
      .update(users)
      .set({ firstName: "Yusuf", lastName: "Partner", username: "yp-hidden", appearInGlobalSearch: false })
      .where(eq(users.id, partner.id))

    const dm = await testUtils.createPrivateChat(viewer, partner)
    // An empty DM (say, one opened from a profile) isn't a conversation yet.
    expect((await searchUsersHandler({ query: "yusuf", limit: 20 }, context(viewer.id))).users).toEqual([])

    await db.insert(messages).values({ messageId: 1, chatId: dm!.id, fromId: partner.id, text: "hi" })
    await db.update(chats).set({ lastMsgId: 1 }).where(eq(chats.id, dm!.id))
    const result = await searchUsersHandler({ query: "yusuf", limit: 20 }, context(viewer.id))
    expect(result.users.map((user) => user.id)).toEqual([BigInt(partner.id)])
  })

  test("lists people you know before strangers, and an exact username first", async () => {
    const { users: [viewer, coworker] } = await testUtils.createSpaceWithMembers("Rank Space", [
      "rpc-search-rank-viewer@example.com",
      "rpc-search-rank-coworker@example.com",
    ])
    await db.update(users).set({ firstName: "Marlo", username: "marlo-coworker" }).where(eq(users.id, coworker.id))
    const strangers = await db
      .insert(users)
      .values([1, 2, 3].map((n) => ({ email: `rpc-search-rank-${n}@example.com`, username: `marlo-stranger-${n}` })))
      .returning()

    const ranked = await searchUsersHandler({ query: "marlo", limit: 3 }, context(viewer.id))
    expect(ranked.users.map((user) => user.id)).toEqual([
      BigInt(coworker.id),
      BigInt(strangers[0]!.id),
      BigInt(strangers[1]!.id),
    ])

    const exact = await searchUsersHandler({ query: "@marlo-stranger-3", limit: 3 }, context(viewer.id))
    expect(exact.users[0]?.id).toBe(BigInt(strangers[2]!.id))
  })

  test("an exact username among contacts survives the limit", async () => {
    const { users: [viewer, first, second] } = await testUtils.createSpaceWithMembers("Exact Space", [
      "rpc-search-exact-viewer@example.com",
      "rpc-search-exact-first@example.com",
      "rpc-search-exact-second@example.com",
    ])
    await db.update(users).set({ username: "noor-long", appearInGlobalSearch: false }).where(eq(users.id, first.id))
    await db.update(users).set({ username: "noor", appearInGlobalSearch: false }).where(eq(users.id, second.id))

    const result = await searchUsersHandler({ query: "noor", limit: 1 }, context(viewer.id))
    expect(result.users.map((user) => user.id)).toEqual([BigInt(second.id)])
  })

  test("a thread in a deleted space no longer makes a hidden user findable", async () => {
    const viewer = await testUtils.createUser("rpc-search-thread-viewer@example.com")
    const other = await testUtils.createUser("rpc-search-thread-other@example.com")
    await db.update(users).set({ firstName: "Wren", appearInGlobalSearch: false }).where(eq(users.id, other.id))
    const space = await testUtils.createSpace("Thread Space")
    const thread = await testUtils.createChat(space!.id, "Shared", "thread", false)
    await testUtils.addParticipant(thread!.id, viewer.id)
    await testUtils.addParticipant(thread!.id, other.id)

    const found = await searchUsersHandler({ query: "wren", limit: 20 }, context(viewer.id))
    expect(found.users.map((user) => user.id)).toEqual([BigInt(other.id)])

    await db.update(spaces).set({ deleted: new Date() }).where(eq(spaces.id, space!.id))
    expect((await searchUsersHandler({ query: "wren", limit: 20 }, context(viewer.id))).users).toEqual([])
  })

  test("autocompletes owned bots while keeping other bots exact-only", async () => {
    const viewer = await testUtils.createUser("rpc-search-bot-viewer@example.com")
    await db.insert(users).values([
      {
        email: "rpc-search-owned-bot@example.com",
        firstName: "Release Helper",
        username: "releasehelperbot",
        bot: true,
        botCreatorId: viewer.id,
      },
      {
        email: "rpc-search-other-bot@example.com",
        firstName: "Other Release Helper",
        username: "otherreleasehelperbot",
        bot: true,
      },
      {
        email: "rpc-search-release-human@example.com",
        firstName: "Release Human",
        username: "releasehuman",
      },
    ])

    const byUsername = await searchUsersHandler({ query: "releasehelp", limit: 20 }, context(viewer.id))
    expect(byUsername.users.map((user) => user.username)).toContain("releasehelperbot")
    expect(byUsername.users.map((user) => user.username)).not.toContain("otherreleasehelperbot")

    const byName = await searchUsersHandler({ query: "Release Helper", limit: 20 }, context(viewer.id))
    expect(byName.users.map((user) => user.username)).toContain("releasehelperbot")
    expect(byName.users.map((user) => user.username)).not.toContain("otherreleasehelperbot")

    const limited = await searchUsersHandler({ query: "@releasehelp", limit: 1 }, context(viewer.id))
    expect(limited.users.map((user) => user.username)).toEqual(["releasehelperbot"])

    const exactOther = await searchUsersHandler({ query: "@otherreleasehelperbot", limit: 20 }, context(viewer.id))
    expect(exactOther.users.map((user) => user.username)).toContain("otherreleasehelperbot")
  })

  test("treats PostgreSQL wildcard characters as literal username text", async () => {
    const viewer = await testUtils.createUser("rpc-search-literal-viewer@example.com")
    await db.insert(users).values([
      { email: "rpc-search-underscore@example.com", username: "literal_under" },
      { email: "rpc-search-letter@example.com", username: "literalXunder" },
      { email: "rpc-search-percent@example.com", username: "literal%percent" },
    ])

    const wildcardOnly = await searchUsersHandler({ query: "__", limit: 20 }, context(viewer.id))
    expect(wildcardOnly.users).toEqual([])

    const underscore = await searchUsersHandler({ query: "literal_", limit: 20 }, context(viewer.id))
    expect(underscore.users.map((user) => user.username)).toEqual(["literal_under"])

    const percent = await searchUsersHandler({ query: "literal%", limit: 20 }, context(viewer.id))
    expect(percent.users.map((user) => user.username)).toEqual(["literal%percent"])
  })
})
