import type { GetMessagesInput, InputPeer, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import { messageId, type MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { dropPins } from "../updates"
import { protocolMessageKey } from "../updates/deferred-message-updates"
import { applyPageAcks } from "../updates/message-ack-update"
import { lostSince } from "./asked"
import { chatIdForPeer } from "./dialog-for-peer"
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

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "getMessages") {
      throw new Error("invalid")
    }
    if (lostSince(db, this.context.peerId, asked)) return

    db.batch(() => {
      for (const message of result.getMessages.messages) {
        if (this.context.again && !db.get(db.ref(DbObjectKind.Message, protocolMessageKey(message)))) continue
        upsertMessage(db, message)
      }
      // What did not come is not there any more: its pin can still be listed here, when it went with older history.
      const chat = chatIdForPeer(db, this.context.peerId)
      const found = new Set(result.getMessages.messages.map((message) => messageId(message.id)))
      if (!chat) return
      dropPins(db, chat, (id) => this.context.messageIds.includes(id) && !found.has(id))
      applyPageAcks(db, chat, result.getMessages)
    })
  }
}

export const getMessages = (context: GetMessagesContext) => new GetMessagesTransaction(context)
