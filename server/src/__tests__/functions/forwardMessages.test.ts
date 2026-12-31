import { beforeEach, describe, expect, spyOn, test } from "bun:test"
import { InputPeer, MessageEntity_Type } from "@inline-chat/protocol/core"
import { db } from "@in/server/db"
import { chatParticipants, chats, files, members, messages, subthreadParentMessages, voices } from "@in/server/db/schema"
import type { DbUser } from "@in/server/db/schema"
import { MessageModel } from "@in/server/db/models/messages"
import { setBotCommands } from "@in/server/functions/bot.setCommands"
import { createBot } from "@in/server/functions/createBot"
import { editMessage } from "@in/server/functions/messages.editMessage"
import { forwardMessages } from "@in/server/functions/messages.forwardMessages"
import { sendMessage } from "@in/server/functions/messages.sendMessage"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { and, eq, sql } from "drizzle-orm"
import { setupTestLifecycle, testUtils } from "../setup"

const runId = Date.now()
let userIndex = 0
const nextEmail = (label: string) => `${label}-${runId}-${userIndex++}@example.com`

setupTestLifecycle()

type Scenario = {
  currentUser: DbUser
  dmPeerUser: DbUser
  sourceChatId: number
  destinationThreadId: number
  sourceMessageId: bigint
  fromPeerId: InputPeer
  toPeerId: InputPeer
}

const createScenario = async ({ sourceFromCurrentUser }: { sourceFromCurrentUser: boolean }): Promise<Scenario> => {
  const currentUser = await testUtils.createUser(nextEmail("current"))
  const dmPeerUser = await testUtils.createUser(nextEmail("dm-peer"))
  const destinationPeerUser = await testUtils.createUser(nextEmail("thread-peer"))
  const space = await testUtils.createSpace("Forward Test Space")
  if (!space) {
    throw new Error("Failed to create test space")
  }

  await db.insert(members).values([
    { userId: currentUser.id, spaceId: space.id, role: "member" },
    { userId: destinationPeerUser.id, spaceId: space.id, role: "member" },
  ])

  const [destinationThread] = await db
    .insert(chats)
    .values({
      type: "thread",
      title: "Private Thread",
      spaceId: space.id,
      publicThread: false,
      createdBy: currentUser.id,
    })
    .returning()
  if (!destinationThread) {
    throw new Error("Failed to create destination thread")
  }

  await db.insert(chatParticipants).values([
    { chatId: destinationThread.id, userId: currentUser.id },
    { chatId: destinationThread.id, userId: destinationPeerUser.id },
  ])

  const sourceDm = await testUtils.createPrivateChat(currentUser, dmPeerUser)
  if (!sourceDm) {
    throw new Error("Failed to create source DM")
  }

  const sourceMessage = await testUtils.createTestMessage({
    messageId: 1,
    chatId: sourceDm.id,
    fromId: sourceFromCurrentUser ? currentUser.id : dmPeerUser.id,
    text: "forward me",
  })

  return {
    currentUser,
    dmPeerUser,
    sourceChatId: sourceDm.id,
    destinationThreadId: destinationThread.id,
    sourceMessageId: BigInt(sourceMessage.messageId),
    fromPeerId: {
      type: { oneofKind: "user", user: { userId: BigInt(dmPeerUser.id) } },
    },
    toPeerId: {
      type: { oneofKind: "chat", chat: { chatId: BigInt(destinationThread.id) } },
    },
  }
}

const forwardedMessageFromDestination = async (destinationThreadId: number) => {
  const [storedMessage] = await db
    .select()
    .from(messages)
    .where(eq(messages.chatId, destinationThreadId))

  if (!storedMessage) {
    throw new Error("Expected forwarded message to be stored")
  }

  return MessageModel.getMessage(storedMessage.messageId, destinationThreadId)
}

const createVoiceForUser = async (userId: number) => {
  const [file] = await db
    .insert(files)
    .values({
      fileUniqueId: `INV-forward-${runId}-${userIndex++}`,
      userId,
      fileType: "voice",
      mimeType: "audio/ogg",
      fileSize: 222,
    })
    .returning()

  if (!file) {
    throw new Error("Failed to create test voice file")
  }

  const [voice] = await db
    .insert(voices)
    .values({
      fileId: file.id,
      duration: 9,
      waveform: Buffer.from([8, 6, 7, 5]),
    })
    .returning()

  if (!voice) {
    throw new Error("Failed to create test voice")
  }

  return voice
}

describe("forwardMessages DM -> private thread", () => {
  beforeEach(() => {
    userIndex = 0
  })

  test("forwards incoming DM message to a private thread", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    const context = testUtils.functionContext({ userId: scenario.currentUser.id, sessionId: 1 })

    const result = await forwardMessages(
      {
        fromPeerId: scenario.fromPeerId,
        toPeerId: scenario.toPeerId,
        messageIds: [scenario.sourceMessageId],
      },
      context,
    )

    expect(result.updates.length).toBeGreaterThan(0)

    const forwarded = await forwardedMessageFromDestination(scenario.destinationThreadId)
    expect(forwarded.text).toBe("forward me")
    expect(forwarded.fwdFromPeerUserId).toBe(scenario.dmPeerUser.id)
    expect(forwarded.fwdFromSenderId).toBe(scenario.dmPeerUser.id)
    expect(forwarded.fwdFromMessageId).toBe(Number(scenario.sourceMessageId))
  })

  test("refuses media only a later server knows, before forwarding anything", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    const later = await testUtils.createTestMessage({
      messageId: 2,
      chatId: scenario.sourceChatId,
      fromId: scenario.dmPeerUser.id,
      text: "shown by later servers",
    })
    await db.execute(sql`update messages set media_type = 'later_kind' where global_id = ${later.globalId}`)

    await expect(
      forwardMessages(
        {
          fromPeerId: scenario.fromPeerId,
          toPeerId: scenario.toPeerId,
          messageIds: [scenario.sourceMessageId, BigInt(later.messageId)],
        },
        testUtils.functionContext({ userId: scenario.currentUser.id, sessionId: 1 }),
      ),
    ).rejects.toMatchObject({ codeNumber: 400 })
    expect(await db.select().from(messages).where(eq(messages.chatId, scenario.destinationThreadId))).toHaveLength(0)
  })

  test("forwards outgoing DM message to a private thread", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: true })
    const context = testUtils.functionContext({ userId: scenario.currentUser.id, sessionId: 1 })

    const result = await forwardMessages(
      {
        fromPeerId: scenario.fromPeerId,
        toPeerId: scenario.toPeerId,
        messageIds: [scenario.sourceMessageId],
      },
      context,
    )

    expect(result.updates.length).toBeGreaterThan(0)

    const forwarded = await forwardedMessageFromDestination(scenario.destinationThreadId)
    expect(forwarded.text).toBe("forward me")
    expect(forwarded.fwdFromPeerUserId).toBeNull()
    expect(forwarded.fwdFromPeerChatId).toBeNull()
    expect(forwarded.fwdFromSenderId).toBeNull()
    expect(forwarded.fwdFromMessageId).toBeNull()
  })

  test("forwards voice media and clones the voice row", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    const voice = await createVoiceForUser(scenario.dmPeerUser.id)
    const [sourceVoiceMessage] = await db
      .insert(messages)
      .values({
        messageId: 2,
        chatId: scenario.sourceChatId,
        fromId: scenario.dmPeerUser.id,
        mediaType: "voice",
        voiceId: voice.id,
      })
      .returning()

    if (!sourceVoiceMessage) {
      throw new Error("Failed to create source voice message")
    }

    const context = testUtils.functionContext({ userId: scenario.currentUser.id, sessionId: 1 })

    const result = await forwardMessages(
      {
        fromPeerId: scenario.fromPeerId,
        toPeerId: scenario.toPeerId,
        messageIds: [BigInt(sourceVoiceMessage.messageId)],
      },
      context,
    )

    expect(result.updates.length).toBeGreaterThan(0)

    const forwarded = await forwardedMessageFromDestination(scenario.destinationThreadId)
    expect(forwarded.voiceId).not.toBeNull()
    expect(forwarded.voice?.id).not.toBe(voice.id)
    expect(forwarded.voice?.duration).toBe(9)
    expect(forwarded.voice?.waveform).toEqual(Buffer.from([8, 6, 7, 5]))
    expect(forwarded.fwdFromPeerUserId).toBe(scenario.dmPeerUser.id)
  })

  test("preserves structural rich content", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: true })
    const context = testUtils.functionContext({ userId: scenario.currentUser.id, sessionId: 1 })
    await editMessage(
      {
        peer: scenario.fromPeerId,
        messageId: scenario.sourceMessageId,
        text: "# Forwarded heading",
        parseMarkdown: true,
      },
      context,
    )

    await forwardMessages(
      {
        fromPeerId: scenario.fromPeerId,
        toPeerId: scenario.toPeerId,
        messageIds: [scenario.sourceMessageId],
      },
      context,
    )

    const forwarded = await forwardedMessageFromDestination(scenario.destinationThreadId)
    expect(forwarded.text).toBe("# Forwarded heading")
    expect(forwarded.blockContent?.blocks[0]?.kind.oneofKind).toBe("heading")
  })

  test("a forwarded bot command is text, also in a chat with that bot", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: true })
    const context = { currentUserId: scenario.currentUser.id, currentSessionId: 1 }
    const { bot } = await createBot({ name: "Agent", username: `agent${scenario.currentUser.id}bot` }, context)
    await setBotCommands({ botUserId: bot!.id, commands: [{ command: "queue", description: "Later" }] }, context)
    const [source] = await db
      .insert(chats)
      .values({ type: "thread", title: "With the bot", publicThread: false, createdBy: scenario.currentUser.id })
      .returning()
    await testUtils.addParticipant(source!.id, scenario.currentUser.id)
    await testUtils.addParticipant(source!.id, Number(bot!.id))
    const chat = (id: number): InputPeer => ({ type: { oneofKind: "chat", chat: { chatId: BigInt(id) } } })
    await sendMessage(
      {
        peerId: chat(source!.id),
        message: "/queue run the tests",
        entities: {
          entities: [
            {
              type: MessageEntity_Type.BOT_COMMAND,
              offset: 0n,
              length: 6n,
              entity: { oneofKind: "botCommand", botCommand: { botUserId: bot!.id } },
            },
          ],
        },
      },
      context,
    )
    const [sent] = await db.select().from(messages).where(eq(messages.chatId, source!.id))

    // First without the bot, where naming it was refused, then with it.
    for (const withBot of [false, true]) {
      if (withBot) await testUtils.addParticipant(scenario.destinationThreadId, Number(bot!.id))
      const { messageIds } = await forwardMessages(
        {
          fromPeerId: chat(source!.id),
          toPeerId: scenario.toPeerId,
          messageIds: [BigInt(sent!.messageId)],
        },
        testUtils.functionContext({ userId: scenario.currentUser.id }),
      )
      const forwarded = await MessageModel.getMessage(messageIds[0]!, scenario.destinationThreadId)
      expect(forwarded.text).toBe("/queue run the tests")
      expect(forwarded.entities?.entities.map((it) => it.entity.oneofKind)).toEqual([undefined])
    }
  })

  test("returns one destination ID per source occurrence in request order", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    await testUtils.createTestMessage({
      messageId: 2,
      chatId: scenario.sourceChatId,
      fromId: scenario.dmPeerUser.id,
      text: "second source message",
    })

    const result = await forwardMessages({
      fromPeerId: scenario.fromPeerId,
      toPeerId: scenario.toPeerId,
      messageIds: [2n, scenario.sourceMessageId, 2n],
    }, testUtils.functionContext({ userId: scenario.currentUser.id }))

    const returnedUpdateIds = result.updates.flatMap((update) =>
      update.update.oneofKind === "updateMessageId" ? [Number(update.update.updateMessageId.messageId)] : [],
    )
    expect(returnedUpdateIds).toEqual(result.messageIds)
    expect(new Set(result.messageIds).size).toBe(3)
    const forwarded = await Promise.all(result.messageIds.map((id) => MessageModel.getMessage(id, scenario.destinationThreadId)))
    expect(forwarded.map((message) => message.text)).toEqual(["second source message", "forward me", "second source message"])
    expect(forwarded.map((message) => message.fwdFromMessageId)).toEqual([2, 1, 2])
  })

  const addSourceMessages = async (scenario: Scenario, ids: number[]) => {
    for (const messageId of ids) {
      await testUtils.createTestMessage({
        messageId, chatId: scenario.sourceChatId, fromId: scenario.dmPeerUser.id, text: `message ${messageId}`,
      })
    }
  }

  const deliveredTexts = async (scenario: Scenario) =>
    (await MessageModel.getMessagesByIds(scenario.destinationThreadId, [1n, 2n, 3n, 4n]))
      .sort((a, b) => a.messageId - b.messageId)
      .map((message) => message.text)

  test("skips a message that is gone and forwards the rest in order", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    await addSourceMessages(scenario, [3])

    const result = await forwardMessages({
      fromPeerId: scenario.fromPeerId,
      toPeerId: scenario.toPeerId,
      messageIds: [scenario.sourceMessageId, 2n, 3n],
    }, testUtils.functionContext({ userId: scenario.currentUser.id }))

    expect(result.messageIds).toHaveLength(2)
    expect(await deliveredTexts(scenario)).toEqual(["forward me", "message 3"])
  })

  test("skips a message deleted while the others are being forwarded", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    await addSourceMessages(scenario, [2, 3])
    const getMessage = MessageModel.getMessage
    const read = spyOn(MessageModel, "getMessage").mockImplementation(async (messageId, chatId) => {
      const message = await getMessage(messageId, chatId)
      if (chatId === scenario.sourceChatId && messageId === Number(scenario.sourceMessageId)) {
        await db.delete(messages).where(and(eq(messages.chatId, chatId), eq(messages.messageId, 2)))
      }
      return message
    })

    try {
      await forwardMessages({
        fromPeerId: scenario.fromPeerId,
        toPeerId: scenario.toPeerId,
        messageIds: [scenario.sourceMessageId, 2n, 3n],
      }, testUtils.functionContext({ userId: scenario.currentUser.id }))
    } finally {
      read.mockRestore()
    }

    expect(await deliveredTexts(scenario)).toEqual(["forward me", "message 3"])
  })

  test("refuses when every message is gone", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })

    await expect(forwardMessages({
      fromPeerId: scenario.fromPeerId,
      toPeerId: scenario.toPeerId,
      messageIds: [999_998n, 999_999n],
    }, testUtils.functionContext({ userId: scenario.currentUser.id })))
      .rejects.toMatchObject({ code: RealtimeRpcError.Code.MESSAGE_ID_INVALID })

    expect(await deliveredTexts(scenario)).toEqual([])
  })

  test("forwards none of them when one is a thread's card, also when asked again", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    const card = await testUtils.createTestMessage({
      messageId: 2,
      chatId: scenario.sourceChatId,
      fromId: scenario.dmPeerUser.id,
      text: "a thread starts here",
    })
    const [child] = await db
      .insert(chats)
      .values({ type: "thread", title: "Side topic", publicThread: false, createdBy: scenario.currentUser.id })
      .returning()
    if (!child) throw new Error("Failed to create the child thread")
    await db.insert(subthreadParentMessages).values({ childChatId: child.id, parentMessageGlobalId: card.globalId })

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(forwardMessages({
        fromPeerId: scenario.fromPeerId,
        toPeerId: scenario.toPeerId,
        messageIds: [scenario.sourceMessageId, BigInt(card.messageId)],
      }, testUtils.functionContext({ userId: scenario.currentUser.id })))
        .rejects.toMatchObject({ code: RealtimeRpcError.Code.BAD_REQUEST })
    }

    expect(await db.select().from(messages).where(eq(messages.chatId, scenario.destinationThreadId))).toEqual([])
  })

  test("reports a failure after the first message as an internal error, which the apps don't send again", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    for (const messageId of [2, 3]) {
      await testUtils.createTestMessage({
        messageId,
        chatId: scenario.sourceChatId,
        fromId: scenario.dmPeerUser.id,
        text: `message ${messageId}`,
      })
    }
    const getMessage = MessageModel.getMessage
    const read = spyOn(MessageModel, "getMessage").mockImplementation(async (messageId, chatId) => {
      if (chatId === scenario.sourceChatId && messageId === 2) throw RealtimeRpcError.BadRequest()
      return getMessage(messageId, chatId)
    })

    try {
      await expect(forwardMessages({
        fromPeerId: scenario.fromPeerId,
        toPeerId: scenario.toPeerId,
        messageIds: [scenario.sourceMessageId, 2n, 3n],
      }, testUtils.functionContext({ userId: scenario.currentUser.id })))
        .rejects.toMatchObject({ code: RealtimeRpcError.Code.INTERNAL_ERROR })
    } finally {
      read.mockRestore()
    }

    const delivered = await db.select().from(messages).where(eq(messages.chatId, scenario.destinationThreadId))
    expect(delivered).toHaveLength(1)
    expect((await MessageModel.getMessage(delivered[0]!.messageId, scenario.destinationThreadId)).text).toBe("forward me")
  })

  test("rejects an inaccessible destination before forwarding any source message", async () => {
    const scenario = await createScenario({ sourceFromCurrentUser: false })
    await db.delete(chatParticipants).where(eq(chatParticipants.userId, scenario.currentUser.id))

    await expect(forwardMessages({
      fromPeerId: scenario.fromPeerId,
      toPeerId: scenario.toPeerId,
      messageIds: [scenario.sourceMessageId],
    }, testUtils.functionContext({ userId: scenario.currentUser.id })))
      .rejects.toMatchObject({ code: RealtimeRpcError.Code.PEER_ID_INVALID })

    const forwarded = await db.select().from(messages).where(eq(messages.chatId, scenario.destinationThreadId))
    expect(forwarded).toEqual([])
  })
})
