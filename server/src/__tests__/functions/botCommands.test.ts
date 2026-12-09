import { beforeEach, describe, expect, test } from "bun:test"
import { setupTestLifecycle, defaultTestContext, testUtils } from "../setup"
import type { FunctionContext } from "../../functions/_types"
import { createBot } from "../../functions/createBot"
import { getBotCommands } from "../../functions/bot.getCommands"
import { getPeerBotCommands } from "../../functions/bot.getPeerCommands"
import { setBotCommands } from "../../functions/bot.setCommands"
import { ChatModel } from "../../db/models/chats"
import { db, schema } from "../../db"
import { createSubthread } from "../../functions/messages.createSubthread"
import { eq } from "drizzle-orm"

describe("bot commands", () => {
  setupTestLifecycle()

  let creator: any
  let otherUser: any
  let creatorContext: FunctionContext
  let otherContext: FunctionContext

  beforeEach(async () => {
    creator = await testUtils.createUser("botcommands-creator@example.com")
    otherUser = await testUtils.createUser("botcommands-other@example.com")

    creatorContext = {
      currentSessionId: defaultTestContext.sessionId,
      currentUserId: creator.id,
    }

    otherContext = {
      currentSessionId: defaultTestContext.sessionId,
      currentUserId: otherUser.id,
    }
  })

  test("creator can replace and fetch bot commands in stable order", async () => {
    const created = await createBot({ name: "Commands Bot", username: "commandstestbot" }, creatorContext)
    const botUserId = created.bot?.id ?? 0n

    const setResult = await setBotCommands(
      {
        botUserId,
        commands: [
          { command: "help", description: "Show help", sortOrder: 20 },
          { command: "start", description: "Start the bot", sortOrder: 10 },
        ],
      },
      creatorContext,
    )

    expect(setResult.commands.map((command) => command.command)).toEqual(["start", "help"])

    const getResult = await getBotCommands({ botUserId }, creatorContext)
    expect(getResult.commands.map((command) => command.command)).toEqual(["start", "help"])
    expect(getResult.commands.map((command) => command.sortOrder)).toEqual([10, 20])
  })

  test("argument hints round-trip, fold whitespace, and clear when blank", async () => {
    const created = await createBot({ name: "Hint Commands Bot", username: "hintcommandstestbot" }, creatorContext)
    const botUserId = created.bot?.id ?? 0n

    const setResult = await setBotCommands(
      {
        botUserId,
        commands: [
          { command: "queue", description: "Queue work", argsHint: "  <instruction>\n " },
          { command: "model", description: "Choose the model", argsHint: "[name]" },
          { command: "status", description: "Show status", argsHint: "   " },
        ],
      },
      creatorContext,
    )
    expect(setResult.commands.map((command) => command.argsHint)).toEqual(["<instruction>", "[name]", undefined])

    const getResult = await getBotCommands({ botUserId }, creatorContext)
    expect(getResult.commands.map((command) => command.argsHint)).toEqual(["<instruction>", "[name]", undefined])
  })

  test("setBotCommands rejects argument hints over 64 characters", async () => {
    const created = await createBot({ name: "Long Hint Bot", username: "longhintcommandstestbot" }, creatorContext)

    await expect(
      setBotCommands(
        {
          botUserId: created.bot?.id ?? 0n,
          commands: [{ command: "queue", description: "Queue work", argsHint: `<${"x".repeat(64)}>` }],
        },
        creatorContext,
      ),
    ).rejects.toThrow()
  })

  test("setBotCommands rejects non-owner", async () => {
    const created = await createBot({ name: "Private Commands Bot", username: "privatecommandstestbot" }, creatorContext)

    await expect(
      setBotCommands(
        {
          botUserId: created.bot?.id ?? 0n,
          commands: [{ command: "start", description: "Start the bot" }],
        },
        otherContext,
      ),
    ).rejects.toThrow()
  })

  test("setBotCommands rejects invalid command names", async () => {
    const created = await createBot({ name: "Invalid Commands Bot", username: "invalidcommandstestbot" }, creatorContext)

    await expect(
      setBotCommands(
        {
          botUserId: created.bot?.id ?? 0n,
          commands: [{ command: "Start", description: "Uppercase should fail" }],
        },
        creatorContext,
      ),
    ).rejects.toThrow()
  })

  test("setBotCommands rejects duplicate command names", async () => {
    const created = await createBot({ name: "Duplicate Commands Bot", username: "duplicatecommandstestbot" }, creatorContext)

    await expect(
      setBotCommands(
        {
          botUserId: created.bot?.id ?? 0n,
          commands: [
            { command: "start", description: "Start the bot" },
            { command: "start", description: "Duplicate start" },
          ],
        },
        creatorContext,
      ),
    ).rejects.toThrow()
  })

  test("getPeerBotCommands returns commands for a DM with a bot", async () => {
    const created = await createBot({ name: "Peer Commands Bot", username: "peercommandstestbot" }, creatorContext)
    const botUserId = Number(created.bot?.id ?? 0n)

    await setBotCommands(
      {
        botUserId: BigInt(botUserId),
        commands: [{ command: "start", description: "Start the bot" }],
      },
      creatorContext,
    )

    await ChatModel.createUserChatAndDialog({
      peerUserId: botUserId,
      currentUserId: creator.id,
    })

    const result = await getPeerBotCommands(
      {
        peerId: {
          type: {
            oneofKind: "user",
            user: { userId: BigInt(botUserId) },
          },
        },
      },
      creatorContext,
    )

    expect(result.bots).toHaveLength(1)
    const firstBot = result.bots[0]
    if (!firstBot) {
      throw new Error("Expected a bot command group")
    }
    expect(firstBot.bot?.username).toBe("peercommandstestbot")
    expect((firstBot.commands ?? []).map((command) => command?.command)).toEqual(["start"])
  })

  test("getPeerBotCommands includes directly participating bots in public space threads", async () => {
    const space = await testUtils.createSpace("Public Bot Commands")
    if (!space) {
      throw new Error("Expected space")
    }
    await db.insert(schema.members).values({
      userId: creator.id,
      spaceId: space.id,
      role: "member",
    })

    const created = await createBot({ name: "Public Thread Bot", username: "publicthreadbot" }, creatorContext)
    const botUserId = Number(created.bot?.id ?? 0n)
    await setBotCommands(
      {
        botUserId: BigInt(botUserId),
        commands: [{ command: "threadreply", description: "Set thread reply mode" }],
      },
      creatorContext,
    )

    const chat = await testUtils.createChat(space.id, "Public Command Thread", "thread", true, creator.id)
    if (!chat) {
      throw new Error("Expected chat")
    }
    await testUtils.addParticipant(chat.id, botUserId)

    const result = await getPeerBotCommands(
      {
        peerId: {
          type: {
            oneofKind: "chat",
            chat: { chatId: BigInt(chat.id) },
          },
        },
      },
      creatorContext,
    )

    expect(result.bots).toHaveLength(1)
    expect(result.bots[0]?.bot?.username).toBe("publicthreadbot")
    expect(result.bots[0]?.commands.map((command) => command.command)).toEqual(["threadreply"])
  })

  test("getPeerBotCommands lists thread participant bots before space-wide bots", async () => {
    const space = await testUtils.createSpace("Ordered Bot Commands")
    if (!space) {
      throw new Error("Expected space")
    }
    await db.insert(schema.members).values({ userId: creator.id, spaceId: space.id, role: "member" })

    // The space-wide bot gets the lower user id, which used to sort first. Each
    // pooled connection caches its own block of the user_id sequence, so
    // creation order does not decide which bot gets it.
    const first = await createBot({ name: "Ordered Bot A", username: "orderedbotabot" }, creatorContext)
    const second = await createBot({ name: "Ordered Bot B", username: "orderedbotbbot" }, creatorContext)
    const [spaceBot, threadBot] = [first.bot!, second.bot!].sort((a, b) => Number(a.id - b.id))
    const spaceBotId = Number(spaceBot!.id)
    const threadBotId = Number(threadBot!.id)
    expect(spaceBotId).toBeLessThan(threadBotId)

    for (const botUserId of [spaceBotId, threadBotId]) {
      await setBotCommands(
        { botUserId: BigInt(botUserId), commands: [{ command: "help", description: "Show help" }] },
        creatorContext,
      )
    }
    await db.insert(schema.members).values({ userId: spaceBotId, spaceId: space.id, role: "member" })

    const chat = await testUtils.createChat(space.id, "Ordered Command Thread", "thread", true, creator.id)
    if (!chat) {
      throw new Error("Expected chat")
    }
    await testUtils.addParticipant(chat.id, threadBotId)

    const result = await getPeerBotCommands(
      { peerId: { type: { oneofKind: "chat", chat: { chatId: BigInt(chat.id) } } } },
      creatorContext,
    )

    expect(result.bots.map((group) => group.bot?.username)).toEqual([threadBot!.username, spaceBot!.username])
  })

  test("getPeerBotCommands inherits parent bot commands in reply threads", async () => {
    const created = await createBot({ name: "Reply Thread Bot", username: "replythreadbot" }, creatorContext)
    const botUserId = Number(created.bot?.id ?? 0n)
    await setBotCommands(
      {
        botUserId: BigInt(botUserId),
        commands: [{ command: "resolve", description: "Resolve the reply thread" }],
      },
      creatorContext,
    )

    const parentChat = await testUtils.createChat(null, "Private Command Parent", "thread", false, creator.id)
    if (!parentChat) {
      throw new Error("Expected parent chat")
    }

    await testUtils.addParticipant(parentChat.id, creator.id)
    await testUtils.addParticipant(parentChat.id, botUserId)

    await db.insert(schema.messages).values({
      chatId: parentChat.id,
      messageId: 1,
      fromId: creator.id,
      text: "anchor",
    })
    await db.update(schema.chats).set({ lastMsgId: 1 }).where(eq(schema.chats.id, parentChat.id))

    const child = await createSubthread(
      {
        parentChatId: BigInt(parentChat.id),
        parentMessageId: 1n,
      },
      creatorContext,
    )

    const result = await getPeerBotCommands(
      {
        peerId: {
          type: {
            oneofKind: "chat",
            chat: { chatId: child.chat.id },
          },
        },
      },
      creatorContext,
    )

    expect(result.bots).toHaveLength(1)
    expect(result.bots[0]?.bot?.username).toBe("replythreadbot")
    expect(result.bots[0]?.commands.map((command) => command.command)).toEqual(["resolve"])
  })
})
