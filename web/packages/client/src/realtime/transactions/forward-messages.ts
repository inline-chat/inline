import type {
  ForwardMessagesInput,
  InputPeer,
  RpcCall,
  RpcResult,
} from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import { protocolId, type ChatID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { applySentUpdates } from "../updates"
import { lostSince } from "./asked"
import { inThread } from "./helpers"
import { Mutation, type Transaction } from "./transaction"

export type ForwardMessagesContext = {
  fromChatId: ChatID
  fromPeerId?: InputPeer
  toPeerId?: InputPeer
  messageIds: readonly MessageID[]
  shareForwardHeader?: boolean
}

export class ForwardMessagesTransaction
  implements Transaction<ForwardMessagesContext> {
  readonly method = Method.FORWARD_MESSAGES
  readonly kind = Mutation()
  readonly context: ForwardMessagesContext

  constructor(context: ForwardMessagesContext) {
    this.context = {
      ...context,
      messageIds: [...new Set(context.messageIds)],
    }
  }

  input(context: ForwardMessagesContext) {
    const payload: ForwardMessagesInput = {
      fromPeerId: context.fromPeerId,
      toPeerId: context.toPeerId,
      messageIds: context.messageIds.map(protocolId),
      shareForwardHeader: context.shareForwardHeader,
    }
    const input: RpcCall["input"] = {
      oneofKind: "forwardMessages",
      forwardMessages: payload,
    }
    return input
  }

  inThread(chatId: ChatID) {
    const { peerId: toPeerId } = inThread({ chatId }, chatId)
    return new ForwardMessagesTransaction({ ...this.context, toPeerId })
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "forwardMessages") {
      throw new Error("invalid")
    }
    if (!lostSince(db, this.context.toPeerId, asked)) applySentUpdates(db, result.forwardMessages.updates)
  }
}

export const forwardMessages = (context: ForwardMessagesContext) =>
  new ForwardMessagesTransaction(context)
