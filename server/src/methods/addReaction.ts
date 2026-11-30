import type { HandlerContext } from "@in/server/controllers/helpers"
import { ReactionModel } from "@in/server/db/models/reactions"
import { Log } from "@in/server/utils/log"
import { RealtimeRpcError } from "@in/server/realtime/errors"
import { Type } from "@sinclair/typebox"
import type { Static } from "@sinclair/typebox"
import { encodeReactionInfo, TReactionInfo } from "../api-types"
import { InlineError } from "../types/errors"
import { TInputId } from "../types/methods"
import { getAuthorizedChat } from "@in/server/modules/authorization/legacyAccessGuards"
import { addReaction } from "@in/server/functions/messages.addReaction"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { isSingleEmoji } from "@in/server/utils/emoji"
import type { InputPeer } from "@inline-chat/protocol/core"

export const Input = Type.Object({
  messageId: TInputId,
  chatId: TInputId,
  emoji: Type.String(),
})

export const Response = Type.Object({
  reaction: TReactionInfo,
})

/**
 * The old HTTP route, run through the realtime function so it validates the emoji and sends the
 * same live updates, pushes and bot events. Responds with the stored reaction, as before.
 */
export const handler = async (
  input: Static<typeof Input>,
  context: HandlerContext,
): Promise<Static<typeof Response>> => {
  try {
    const chatId = Number(input.chatId)
    if (isNaN(chatId)) {
      throw new InlineError(InlineError.ApiError.BAD_REQUEST)
    }
    const messageId = Number(input.messageId)
    if (isNaN(messageId)) {
      throw new InlineError(InlineError.ApiError.BAD_REQUEST)
    }
    // Access first: someone outside the chat learns nothing from the emoji check.
    const chat = await getAuthorizedChat(chatId, context.currentUserId)
    const emoji = input.emoji.trim()
    if (!isSingleEmoji(emoji)) {
      throw new InlineError(InlineError.ApiError.BAD_REQUEST)
    }
    const peer: InputPeer = Encoders.peerFromChat(chat, { currentUserId: context.currentUserId })
    await addReaction(
      { emoji, messageId: BigInt(messageId), peer },
      { currentUserId: context.currentUserId, currentSessionId: 0 },
    )

    // Present whether this call added it or it was already there.
    const reaction = (await ReactionModel.getReactions(BigInt(messageId), BigInt(chatId))).find(
      (candidate) => candidate.userId === context.currentUserId && candidate.emoji === emoji,
    )
    if (!reaction) {
      throw new InlineError(InlineError.ApiError.INTERNAL)
    }

    return {
      reaction: encodeReactionInfo(reaction),
    }
  } catch (error) {
    if (error instanceof RealtimeRpcError) {
      throw new InlineError(
        error.code === RealtimeRpcError.Code.BAD_REQUEST
          ? InlineError.ApiError.BAD_REQUEST
          : InlineError.ApiError.PEER_INVALID,
      )
    }
    if (error instanceof InlineError) {
      throw error
    }
    Log.shared.error("Failed to add reaction", error)
    throw new InlineError(InlineError.ApiError.INTERNAL)
  }
}
