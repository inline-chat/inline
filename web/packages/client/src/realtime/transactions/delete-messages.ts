import type { DeleteMessagesInput, InputPeer, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import { protocolId, type ChatID, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { applyAnswer } from "../updates"
import { lostSince } from "./asked"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type DeleteMessagesContext = {
  chatId: ChatID
  messageIds: MessageID[]
  peerId?: InputPeer
}

export class DeleteMessagesTransaction implements Transaction<DeleteMessagesContext> {
  readonly method = Method.DELETE_MESSAGES
  // DELETE_MESSAGES fails when the target is already absent, so replay after
  // an ambiguous response is not idempotent in the current server contract.
  readonly kind = Mutation({ transient: true })
  readonly context: DeleteMessagesContext

  constructor(context: DeleteMessagesContext) {
    this.context = context
  }

  get lane() {
    return lanes.messages(this.context.chatId)
  }

  input(context: DeleteMessagesContext) {
    const payload: DeleteMessagesInput = {
      messageIds: context.messageIds.map(protocolId),
      peerId: context.peerId,
    }

    const input: RpcCall["input"] = { oneofKind: "deleteMessages", deleteMessages: payload }
    return input
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "deleteMessages") {
      throw new Error("invalid")
    }

    if (!lostSince(db, this.context.peerId, asked)) applyAnswer(db, result.deleteMessages.updates)
  }
}

export const deleteMessages = (context: DeleteMessagesContext) => new DeleteMessagesTransaction(context)
