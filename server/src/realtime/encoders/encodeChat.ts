import { getChatAcknowledgements } from "@in/server/db/models/acknowledgements"
import { Chat, Peer, type ChatPermissions, type FollowingBots } from "@inline-chat/protocol/core"
import type { DbChat } from "@in/server/db/schema"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { Log } from "@in/server/utils/log"
import {
  resolveChatPermissions,
  resolveChatPermissionsBatch,
  resolveChatPermissionsForUsers,
} from "@in/server/modules/authorization/chatPermissions"
import type { Transaction } from "@in/server/db/types"
import { chatAgentContext } from "@in/server/modules/agentConfiguration"
import { getFollowingBotUserIds } from "@in/server/modules/followingBots"

type EncodeChatOptions = {
  encodingForUserId: number
  permissions?: ChatPermissions
}

export function encodeChat(chat: DbChat, { encodingForUserId, permissions }: EncodeChatOptions): Chat {
  let peerId: Peer | undefined

  if (chat.type === "private") {
    const userId = chat.minUserId == encodingForUserId ? chat.maxUserId : chat.minUserId

    if (!userId) {
      Log.shared.error("User ID is required for private chat", { chatId: chat.id })
      throw new Error("User ID is required")
    }

    peerId = {
      type: {
        oneofKind: "user",
        user: { userId: BigInt(userId) },
      },
    }
  } else if (chat.type === "thread") {
    peerId = {
      type: {
        oneofKind: "chat",
        chat: { chatId: BigInt(chat.id) },
      },
    }
  }

  return {
    id: BigInt(chat.id),
    title: chat.title ?? "",
    spaceId: chat.spaceId ? BigInt(chat.spaceId) : undefined,
    description: chat.description ?? undefined,

    emoji: chat.emoji ?? undefined,
    isPublic: chat.publicThread ?? false,
    lastMsgId: chat.lastMsgId ? BigInt(chat.lastMsgId) : undefined,
    peerId: peerId,
    date: encodeDateStrict(chat.date),
    createdBy: chat.createdBy ? BigInt(chat.createdBy) : undefined,
    parentChatId: chat.parentChatId ? BigInt(chat.parentChatId) : undefined,
    parentMessageId: chat.parentMessageId ? BigInt(chat.parentMessageId) : undefined,
    untitled: chat.isUntitled === true ? true : undefined,
    number: chat.threadNumber ?? undefined,
    permissions,
    seq: chat.updateSeq ?? 0,
    agentContext: chatAgentContext(chat),
    autoDeletePeriod: chat.autoDeletePeriod ?? undefined,
  }
}

/** Unset for a DM, whose bot takes every message as it is. */
export function encodeFollowingBots(botUserIds: number[] | undefined): FollowingBots | undefined {
  return botUserIds && { userIds: botUserIds.map(BigInt) }
}

export async function encodeChatForUser(
  chat: DbChat,
  options: { encodingForUserId: number; tx?: Transaction },
): Promise<Chat> {
  const permissions = await resolveChatPermissions(chat, options.encodingForUserId, options.tx)
  const [acknowledgements, followingBots] = await Promise.all([
    getChatAcknowledgements([chat.id], { tx: options.tx }),
    getFollowingBotUserIds([chat], { tx: options.tx }),
  ])
  return {
    ...encodeChat(chat, { encodingForUserId: options.encodingForUserId, permissions }),
    acknowledgements: { cursors: acknowledgements.get(chat.id) ?? [] },
    followingBots: encodeFollowingBots(followingBots.get(chat.id)),
  }
}

export async function encodeChatsForUser(
  chats: DbChat[],
  options: { encodingForUserId: number; tx?: Transaction },
): Promise<Chat[]> {
  const permissionsByChatId = await resolveChatPermissionsBatch(chats, options.encodingForUserId, options.tx)
  const [acknowledgements, followingBots] = await Promise.all([
    getChatAcknowledgements(
      chats.map((chat) => chat.id),
      { tx: options.tx },
    ),
    getFollowingBotUserIds(chats, { tx: options.tx }),
  ])
  return chats.map((chat) => ({
    ...encodeChat(chat, {
      ...options,
      permissions: permissionsByChatId.get(chat.id) ?? { canUpdateInfo: false },
    }),
    acknowledgements: { cursors: acknowledgements.get(chat.id) ?? [] },
    followingBots: encodeFollowingBots(followingBots.get(chat.id)),
  }))
}

export async function encodeChatForUsers(chat: DbChat, userIds: number[]): Promise<Map<number, Chat>> {
  const permissionsByUserId = await resolveChatPermissionsForUsers([chat], userIds)
  const [acknowledgementsByChatId, followingBotsByChatId] = await Promise.all([
    getChatAcknowledgements([chat.id]),
    getFollowingBotUserIds([chat]),
  ])
  const acknowledgements = { cursors: acknowledgementsByChatId.get(chat.id) ?? [] }
  const followingBots = encodeFollowingBots(followingBotsByChatId.get(chat.id))
  return new Map(
    userIds.map((userId) => [
      userId,
      {
        ...encodeChat(chat, {
          encodingForUserId: userId,
          permissions: permissionsByUserId.get(userId)?.get(chat.id) ?? { canUpdateInfo: false },
        }),
        acknowledgements,
        followingBots,
      },
    ]),
  )
}
