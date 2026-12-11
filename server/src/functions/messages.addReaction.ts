import type { InputPeer, Update } from "@inline-chat/protocol/core"
import { ChatModel } from "@in/server/db/models/chats"
import type { FunctionContext } from "@in/server/functions/_types"
import { Updates } from "@in/server/modules/updates/updates"
import { ReactionModel } from "../db/models/reactions"
import type { DbReaction } from "@in/server/db/schema"
import { encodeDateStrict } from "@in/server/realtime/encoders/helpers"
import { BotUpdateProjector } from "@in/server/modules/botUpdates/projector"
import { getUpdateGroupFromInputPeer } from "@in/server/modules/updates"
import { isSingleEmoji } from "@in/server/utils/emoji"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { recordChatParticipation } from "@in/server/modules/notifications/desktopPushSuppression"
import { notifyAuthorOfReaction } from "@in/server/modules/notifications/reactionNotification"
import { Log } from "@in/server/utils/log"

const log = new Log("functions.addReaction")

type Input = {
  emoji: string
  messageId: bigint
  peer: InputPeer
}

type Output = {
  updates: Update[]
  /** The stored reaction: the one this call added, or the one already there. */
  reaction: DbReaction
}

export const addReaction = async (input: Input, context: FunctionContext): Promise<Output> => {
  const emoji = input.emoji.trim()
  if (!isSingleEmoji(emoji)) throw RealtimeRpcError.BadRequest()

  const chat = await ChatModel.getChatFromInputPeerUnchecked(input.peer, context)
  const chatId = chat.id
  const updateGroup = await getUpdateGroupFromInputPeer(input.peer, { currentUserId: context.currentUserId })

  const { reaction, added } = await ReactionModel.storeReaction({
    messageId: Number(input.messageId),
    chatId: chatId,
    userId: context.currentUserId,
    emoji,
    date: new Date(),
  })

  if (!added) {
    return { updates: [], reaction }
  }

  const update: Update = {
    update: {
      oneofKind: "updateReaction",
      updateReaction: {
        reaction: {
          emoji: reaction.emoji,
          messageId: BigInt(reaction.messageId),
          chatId: BigInt(reaction.chatId),
          userId: BigInt(reaction.userId),
          date: encodeDateStrict(reaction.date),
        },
      },
    },
  }

  await Updates.shared.pushUpdate([update], {
    peerId: input.peer,
    currentUserId: context.currentUserId,
    updateGroup,
  })

  BotUpdateProjector.reactionChanged({
    chat,
    messageId: Number(input.messageId),
    actorUserId: context.currentUserId,
    emoji,
    added: true,
  })
  void recordChatParticipation(context, chatId)
  void notifyAuthorOfReaction({
    chat,
    messageId: Number(input.messageId),
    reactorUserId: context.currentUserId,
    emoji,
    updateGroup,
  }).catch((error: unknown) => {
    log.warn("Failed to send reaction notification", { chatId, error })
  })

  return { updates: [update], reaction }
}
