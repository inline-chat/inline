import { describe, expect, test, beforeEach, spyOn } from "bun:test"
import { createBot, MAX_BOTS_PER_PRO_USER, MAX_BOTS_PER_USER } from "../../functions/createBot"
import { setupTestLifecycle, defaultTestContext, testUtils } from "../setup"
import type { FunctionContext } from "../../functions/_types"
import { db } from "@in/server/db"
import * as schema from "@in/server/db/schema"
import { and, eq } from "drizzle-orm"
import { BotAlerts } from "@in/server/modules/bot-events/alerts"
import { UpdatesModel } from "@in/server/db/models/updates"

describe("createBot", () => {
  // Setup test lifecycle
  setupTestLifecycle()

  let testUser: any
  let mockFunctionContext: FunctionContext

  beforeEach(async () => {
    // Create a test user to use as the bot creator
    testUser = await testUtils.createUser("creator@example.com")

    mockFunctionContext = {
      currentSessionId: defaultTestContext.sessionId,
      currentUserId: testUser.id,
    }
  })

  test("should create a bot with valid input", async () => {
    const input = {
      name: "Test Bot",
      username: "testbot",
    }

    const result = await createBot(input, mockFunctionContext)

    expect(result.bot).toBeDefined()
    expect(result.bot?.firstName).toBe("Test Bot")
    expect(result.bot?.username).toBe("testbot")
    expect(result.bot?.bot).toBe(true)
    expect(result.token).toBeDefined()
    expect(typeof result.token).toBe("string")
    expect(result.token.length).toBeGreaterThan(0)
  })

  test("opens the new bot's DM in the owner's chat list on every device, without a message", async () => {
    const result = await createBot({ name: "Codex", username: "owner_codex_bot" }, mockFunctionContext)
    const botId = Number(result.bot?.id)

    const [chat] = await db
      .select()
      .from(schema.chats)
      .where(
        and(
          eq(schema.chats.type, "private"),
          eq(schema.chats.minUserId, Math.min(testUser.id, botId)),
          eq(schema.chats.maxUserId, Math.max(testUser.id, botId)),
        ),
      )
    expect(chat).toBeDefined()
    expect(chat?.lastMsgId ?? null).toBeNull()

    const chatDialogs = await db.select().from(schema.dialogs).where(eq(schema.dialogs.chatId, chat!.id))
    expect(chatDialogs.map((dialog) => dialog.userId)).toEqual([testUser.id])
    expect(chatDialogs[0]?.open).toBe(true)
    expect(chatDialogs[0]?.chatListHidden ?? null).not.toBe(true)

    const ownerUpdates = await db.query.updates.findMany({
      where: { bucket: schema.UpdateBucket.User, entityId: testUser.id },
    })
    const chatOpens = ownerUpdates
      .map((update) => UpdatesModel.decrypt(update).payload.update)
      .flatMap((update) => (update.oneofKind === "userChatOpen" ? [update.userChatOpen] : []))
      .filter((open) => Number(open.chat?.id) === chat!.id)
    expect(chatOpens).toHaveLength(1)
    // Other devices have never seen the bot; the open carries it so the chat has a name.
    expect(Number(chatOpens[0]?.user?.id)).toBe(botId)
  })

  test("normalizes bot usernames and enforces the length limit", async () => {
    const result = await createBot({ name: "Test", username: "@@Déploy-Bot" }, mockFunctionContext)
    expect(result.bot?.username).toBe("Deploy_Bot")
    await expect(createBot({ name: "Test", username: "a".repeat(62) + "bot" }, mockFunctionContext)).rejects.toThrow()
  })

  test("should fail with invalid username", async () => {
    const input = {
      name: "Test Bot",
      username: "a", // Too short
    }

    await expect(createBot(input, mockFunctionContext)).rejects.toThrow()
  })

  test("should fail when username does not end with bot", async () => {
    const input = {
      name: "Test Bot",
      username: "notvalid",
    }

    await expect(createBot(input, mockFunctionContext)).rejects.toThrow()
  })

  test("should fail with empty name", async () => {
    const input = {
      name: "",
      username: "testbot2",
    }

    await expect(createBot(input, mockFunctionContext)).rejects.toThrow()
  })

  test("should fail with duplicate username", async () => {
    const input1 = {
      name: "Test Bot 1",
      username: "duplicatebot",
    }

    const input2 = {
      name: "Test Bot 2",
      username: "duplicatebot", // Same username
    }

    await createBot(input1, mockFunctionContext)
    await expect(createBot(input2, mockFunctionContext)).rejects.toThrow()
  })

  test("should fail with reserved username", async () => {
    await expect(
      createBot(
        {
          name: "Reserved Bot",
          username: "inlinebot",
        },
        mockFunctionContext,
      ),
    ).rejects.toThrow()
  })

  test("should create bot and add to space when addToSpace is provided", async () => {
    // Create a test space first
    const space = await testUtils.createSpace("Test Space")

    if (!space) {
      throw new Error("Failed to create test space")
    }
    await db.insert(schema.members).values({
      spaceId: space.id,
      userId: testUser.id,
      role: "owner",
    })

    const input = {
      name: "Space Bot",
      username: "spacebot",
      addToSpace: BigInt(space.id),
    }

    const result = await createBot(input, mockFunctionContext)

    expect(result.bot).toBeDefined()
    expect(result.bot?.firstName).toBe("Space Bot")
    expect(result.bot?.username).toBe("spacebot")
    expect(result.bot?.bot).toBe(true)
    expect(result.token).toBeDefined()
    expect(typeof result.token).toBe("string")
    expect(
      await db
        .select()
        .from(schema.members)
        .where(
          and(
            eq(schema.members.spaceId, space.id),
            eq(schema.members.userId, Number(result.bot?.id)),
          ),
        ),
    ).toHaveLength(1)
  })

  test("keeps bot creation successful when addToSpace admission is rejected without invite alerts", async () => {
    const space = await testUtils.createSpace("Rejected Bot Space")
    if (!space) throw new Error("Failed to create test space")
    await db.insert(schema.members).values({
      spaceId: space.id,
      userId: testUser.id,
      role: "member",
    })
    const inviteAlert = spyOn(BotAlerts, "spaceInvite")

    try {
      const result = await createBot(
        {
          name: "Rejected Space Bot",
          username: "rejectedspacebot",
          addToSpace: BigInt(space.id),
        },
        mockFunctionContext,
      )

      expect(result.bot?.username).toBe("rejectedspacebot")
      expect(
        await db
          .select()
          .from(schema.members)
          .where(
            and(
              eq(schema.members.spaceId, space.id),
              eq(schema.members.userId, Number(result.bot?.id)),
            ),
          ),
      ).toHaveLength(0)
      expect(inviteAlert).not.toHaveBeenCalled()
    } finally {
      inviteAlert.mockRestore()
    }
  })

  test("should allow 50 bots per creator and reject the 51st", async () => {
    expect(MAX_BOTS_PER_USER).toBe(50)
    for (let index = 0; index < MAX_BOTS_PER_USER; index++) {
      await createBot({ name: `Bot ${index + 1}`, username: `limitbot${index + 1}bot` }, mockFunctionContext)
    }

    await expect(createBot({ name: "Overflow Bot", username: "overflowbot" }, mockFunctionContext)).rejects.toMatchObject({
      message: "bot_limit",
      publicReason: "bot_limit",
    })
  })

  test("should let pro creators go past the free limit up to 500", async () => {
    expect(MAX_BOTS_PER_PRO_USER).toBe(500)
    await db.update(schema.users).set({ isPro: true }).where(eq(schema.users.id, testUser.id))
    await db.insert(schema.users).values(
      Array.from({ length: MAX_BOTS_PER_PRO_USER - 1 }, (_, index) => ({
        firstName: `Seeded ${index + 1}`,
        username: `seeded${index + 1}bot`,
        bot: true,
        botCreatorId: testUser.id,
      })),
    )

    const result = await createBot({ name: "Last Pro Bot", username: "lastprobot" }, mockFunctionContext)
    expect(result.bot?.username).toBe("lastprobot")
    await expect(createBot({ name: "Overflow Bot", username: "overflowbot" }, mockFunctionContext)).rejects.toMatchObject({
      message: "bot_limit",
      publicReason: "bot_limit",
    })
  })
})
