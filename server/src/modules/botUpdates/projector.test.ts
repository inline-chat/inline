import { describe, expect, test } from "bun:test"
import type { BotEventMessage } from "@inline-chat/bot-api-types"
import type { MessageEntities } from "@inline-chat/protocol/core"
import type { DbChat } from "@in/server/db/schema"
import type { DbFullMessage } from "@in/server/db/models/messages"
import { encodeAgentThreadContext } from "@in/server/modules/agentConfiguration"
import {
  activationReason,
  agentMentionTargetForChat,
  encodeBotActions,
  encodeBotMedia,
  foreignBotActivationAllowed,
  hasConsumableAgentContent,
  hasResolvedBoundAgent,
} from "@in/server/modules/botUpdates/projector"

const BOT_ID = 20

const mention = (botUserId = BOT_ID, agentId?: number): MessageEntities => ({
  entities: [{
    type: 2,
    offset: 0n,
    length: 6n,
    entity: {
      oneofKind: "mention",
      mention: { userId: BigInt(botUserId), agentId: agentId === undefined ? undefined : BigInt(agentId) },
    },
  }],
})

const multipleAgentMentions = (...agentIds: number[]): MessageEntities => ({
  entities: agentIds.map((agentId, index) => ({
    type: 2,
    offset: BigInt(index * 7),
    length: 6n,
    entity: {
      oneofKind: "mention" as const,
      mention: { userId: BigInt(BOT_ID), agentId: BigInt(agentId) },
    },
  })),
})

const chat = (bound: boolean, agentId?: number): DbChat => ({
  id: 100,
  type: "thread",
  agentContext: bound
    ? encodeAgentThreadContext({
        botUserId: BigInt(BOT_ID),
        agentId: agentId === undefined ? undefined : BigInt(agentId),
        configuration: undefined,
      })
    : null,
} as DbChat)

const message = (fromId: number, fromBot: boolean, entities?: MessageEntities): DbFullMessage => ({
  fromId,
  from: { id: fromId, bot: fromBot },
  entities: entities ?? null,
} as DbFullMessage)

describe("Bot activation routing", () => {
  test("a bound Chat addresses ordinary human traffic independently of legacy trigger mode", () => {
    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "mentions" },
      chat: chat(true, 73),
      message: message(30, false),
      reply: null,
    })).toBe("all")

    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "mentions" },
      chat: chat(false),
      message: message(30, false),
      reply: null,
    })).toBeUndefined()
  })

  test("a person writing in a thread opened on the bot's message answers the bot", () => {
    const routed = (threadAnchorSenderId: number | undefined, from = message(30, false)) => activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "mentions" },
      chat: chat(false),
      message: from,
      reply: null,
      threadAnchorSenderId,
    })
    expect(routed(BOT_ID)).toBe("reply")
    expect(routed(30)).toBeUndefined()
    expect(routed(undefined)).toBeUndefined()
    // Two bots in one thread must not keep answering each other.
    expect(routed(BOT_ID, message(31, true))).toBeUndefined()
  })

  test("all bot-to-bot activation is exact-mention-only", () => {
    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(true),
      message: message(30, true),
      reply: null,
    })).toBeUndefined()

    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(true),
      message: message(30, true, mention()),
      reply: null,
    })).toBe("mention")
  })

  test("same-bot handoff requires a distinct source Chat and bound destination", () => {
    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(true),
      message: message(BOT_ID, true, mention()),
      reply: null,
      sourceChatId: 90,
    })).toBe("mention")

    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(true),
      message: message(BOT_ID, true, mention()),
      reply: null,
      sourceChatId: 100,
    })).toBeUndefined()

    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(false),
      message: message(BOT_ID, true, mention()),
      reply: null,
      sourceChatId: 90,
    })).toBeUndefined()
  })

  test("bot handoff must mention the exact Agent bound to the destination", () => {
    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(true, 73),
      message: message(30, true, mention(BOT_ID, 73)),
      reply: null,
    })).toBe("mention")

    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(true, 73),
      message: message(30, true, mention(BOT_ID, 74)),
      reply: null,
    })).toBeUndefined()

    expect(activationReason({
      stream: { botUserId: BOT_ID, messageTrigger: "all" },
      chat: chat(true, 73),
      message: message(BOT_ID, true, mention(BOT_ID, 74)),
      reply: null,
      sourceChatId: 90,
    })).toBeUndefined()
  })

  test("a bound Chat resolves the exact bound Agent rather than the first sibling mention", () => {
    expect(agentMentionTargetForChat(
      multipleAgentMentions(72, 73),
      BOT_ID,
      chat(true, 73),
    )).toBe(73)

    expect(agentMentionTargetForChat(
      multipleAgentMentions(72, 73),
      BOT_ID,
      chat(true),
    )).toBeUndefined()

    expect(agentMentionTargetForChat(undefined, BOT_ID, chat(true, 73))).toBe(73)
  })

  test("only content present in the projected Bot message is consumable", () => {
    expect(hasConsumableAgentContent({ text: "  " } as BotEventMessage)).toBe(false)
    expect(hasConsumableAgentContent({ text: "hello" } as BotEventMessage)).toBe(true)
    expect(hasConsumableAgentContent({ rich_message: {} } as BotEventMessage)).toBe(true)
    expect(hasConsumableAgentContent({ media: { type: "document" } } as BotEventMessage)).toBe(true)
    expect(hasConsumableAgentContent({ media: { type: "nudge" } } as BotEventMessage)).toBe(false)
  })

  test("a missing persisted Agent makes its bound Chat fail closed", () => {
    expect(hasResolvedBoundAgent(chat(true, 73), BOT_ID, undefined)).toBe(false)
    expect(hasResolvedBoundAgent(chat(true), BOT_ID, undefined)).toBe(true)
    expect(hasResolvedBoundAgent(chat(false), BOT_ID, undefined)).toBe(true)
  })

  test("a foreign bot can address your bot only in chats you can access", () => {
    const owner = 7
    const attacker = 9
    // Same owner: delegation between your own bots is allowed anywhere.
    expect(foreignBotActivationAllowed({ senderBotOwnerId: owner, targetBotOwnerId: owner, recipientUserIds: [] })).toBe(true)
    // Another user's bot in a thread without you: dropped.
    expect(foreignBotActivationAllowed({
      senderBotOwnerId: attacker,
      targetBotOwnerId: owner,
      recipientUserIds: [attacker, 100, 200],
    })).toBe(false)
    // Another user's bot in a chat you're part of: still delivered.
    expect(foreignBotActivationAllowed({
      senderBotOwnerId: attacker,
      targetBotOwnerId: owner,
      recipientUserIds: [attacker, owner, 100, 200],
    })).toBe(true)
    // Unknown ownership fails closed.
    expect(foreignBotActivationAllowed({ senderBotOwnerId: null, targetBotOwnerId: null, recipientUserIds: [] })).toBe(false)
  })
})

describe("Bot action projection", () => {
  test("a compose action reaches the bot API with its composer text", () => {
    expect(encodeBotActions({
      rows: [{ actions: [{ actionId: "draft", text: "Draft", action: { oneofKind: "compose", compose: { text: "Summarize" } }, style: 1, requiredGrant: 0 }] }],
    })).toEqual([[{ action_id: "draft", text: "Draft", style: "primary", type: "compose", compose_text: "Summarize" }]])
  })
})

test("received documents keep their file name", () => {
  const document = (fileName: string | null) => ({
    document: { fileName, file: { fileUniqueId: "IND_doc", mimeType: "text/csv" }, photo: null },
  } as unknown as DbFullMessage)
  expect(encodeBotMedia(document("q3-forecast.csv"))).toMatchObject({
    type: "document",
    file: { file_id: "IND_doc", mime_type: "text/csv", file_name: "q3-forecast.csv" },
  })
  expect(encodeBotMedia(document(null))).toMatchObject({ file: { file_name: undefined } })
})
