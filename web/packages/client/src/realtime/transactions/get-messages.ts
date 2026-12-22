import type { GetMessagesInput, InputPeer, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import type { MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { protocolMessageKey } from "../updates/deferred-message-updates"
import { toBigInt } from "./helpers"
import { upsertMessage } from "./mappers"
import { Query, type Transaction } from "./transaction"

export type GetMessagesContext = {
  peerId?: InputPeer
  messageIds: MessageID[]
  /**
   * Read messages again that are here already. One that is gone when the
   * answer comes was deleted meanwhile, and stays gone.
   */
  again?: boolean
}

export class GetMessagesTransaction implements Transaction<GetMessagesContext> {
  readonly method = Method.GET_MESSAGES
  readonly kind = Query()
  readonly context: GetMessagesContext

  constructor(context: GetMessagesContext) {
    this.context = context
  }

  input(context: GetMessagesContext) {
    const payload: GetMessagesInput = {
      peerId: context.peerId,
      messageIds: context.messageIds.map((id) => toBigInt(id)!),
    }

    const input: RpcCall["input"] = { oneofKind: "getMessages", getMessages: payload }
    return input
  }

  apply(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "getMessages") {
      throw new Error("invalid")
    }

    db.batch(() => {
      for (const message of result.getMessages.messages) {
        if (this.context.again && !db.get(db.ref(DbObjectKind.Message, protocolMessageKey(message)))) continue
        upsertMessage(db, message)
      }
    })
  }
}

export const getMessages = (context: GetMessagesContext) => new GetMessagesTransaction(context)
