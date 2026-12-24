import type { InputPeer, MessageAcks, Message } from "@inline-chat/protocol/core"
import { MessageModel, type DbFullMessage } from "@in/server/db/models/messages"
import type { FunctionContext } from "@in/server/functions/_types"
import { getMessageThreadProjectionsMap } from "@in/server/modules/subthreads"
import { getMessageAcknowledgements } from "@in/server/db/models/acknowledgements"
import { Encoders } from "@in/server/realtime/encoders/encoders"
import { applyUnreadActivityFlags } from "@in/server/modules/activityItems"
import { RealtimeRpcError } from "@in/server/realtime/errors"

import { MAX_HISTORY_ID, withHistorySnapshot } from "@in/server/modules/message/historySnapshot"

type Input = {
  peerId: InputPeer
  messageIds: bigint[]
}

type Output = {
  messages: Message[]
  messageAcks: MessageAcks
  seq: bigint
}

// Preserve the CLI's maximum exact-message selection. Bound the raw array so
// repeated IDs cannot bypass the input-work budget through deduplication.
export const MAX_GET_MESSAGES_IDS = 1_000

export const getMessages = async (input: Input, context: FunctionContext): Promise<Output> => {
  validateMessageIds(input.messageIds)

  return withHistorySnapshot(input.peerId, context.currentUserId, async (tx, chat) => {
    if (input.messageIds.length === 0) {
      return { messages: [], messageAcks: { acks: [], users: [] }, seq: BigInt(chat.updateSeq ?? 0) }
    }

    const uniqueIds = uniqueMessageIds(input.messageIds)
    const fullMessages = await MessageModel.getMessagesByIds(chat.id, uniqueIds, { tx })
    const orderedMessages = orderMessagesByRequestedIds(uniqueIds, fullMessages)
    const threadProjections = await getMessageThreadProjectionsMap({
      parentChatId: chat.id,
      parentMessageIds: orderedMessages.map((message) => message.messageId),
      userId: context.currentUserId,
      tx,
    })

    const canonicalPeer = Encoders.peerFromChat(chat, { currentUserId: context.currentUserId })

    const encodedMessages = orderedMessages.map((message) => {
      const threadProjection = threadProjections.get(message.messageId)
      return Encoders.fullMessage({
        message,
        encodingForUserId: context.currentUserId,
        encodingForPeer: { inputPeer: canonicalPeer },
        replies: threadProjection?.replies,
        subthread: threadProjection?.subthread,
      })
    })
    await applyUnreadActivityFlags({ userId: context.currentUserId, chatId: chat.id, messages: encodedMessages, tx })

    return {
      seq: BigInt(chat.updateSeq ?? 0), messages: encodedMessages,
      messageAcks: await getMessageAcknowledgements(tx, chat.id, orderedMessages.map(message => message.messageId)),
    }
  })
}

function validateMessageIds(messageIds: bigint[]): void {
  if (messageIds.length > MAX_GET_MESSAGES_IDS) {
    throw RealtimeRpcError.BadRequest()
  }
  for (const messageId of messageIds) {
    if (messageId <= 0n || messageId > MAX_HISTORY_ID) {
      throw RealtimeRpcError.MessageIdInvalid()
    }
  }
}

function uniqueMessageIds(messageIds: bigint[]): bigint[] {
  return Array.from(new Set(messageIds))
}

function orderMessagesByRequestedIds(requestedIds: bigint[], messages: DbFullMessage[]): DbFullMessage[] {
  const byMessageId = new Map<number, DbFullMessage>(messages.map((message) => [message.messageId, message]))
  const ordered: DbFullMessage[] = []

  for (const requestedId of requestedIds) {
    const message = byMessageId.get(Number(requestedId))
    if (message) {
      ordered.push(message)
    }
  }

  return ordered
}
