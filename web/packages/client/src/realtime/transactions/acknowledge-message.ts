import type { InputPeer, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import { protocolId, type ChatID, type MessageID } from "@inline/ids"
import type { AuthStore } from "../../auth"
import type { Db } from "../../database"
import { DbObjectKind, messageKey, type AckMutationIntent, type Message } from "../../database/models"
import { applyAnswer } from "../updates"
import { accountUserId } from "../updates/account-context"
import { lostSince } from "./asked"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"
import { TransactionId } from "./transaction-id"

export type AcknowledgeMessageContext = {
  chatId: ChatID
  messageId: MessageID
  peerId?: InputPeer
  /** Take it back. */
  clear: boolean
}

/**
 * Say "I've got this" on a message, or take it back. It names the state it
 * changes (`expectedRevision`), and the server leaves another one as it is:
 * it can be sent again, and an old one undoes nothing.
 */
export class AcknowledgeMessageTransaction implements Transaction<AcknowledgeMessageContext> {
  readonly method = Method.ACKNOWLEDGE_MESSAGES
  readonly kind = Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })
  private readonly intentId = TransactionId.generate()
  private expected: bigint | undefined

  constructor(readonly context: AcknowledgeMessageContext) {}

  get lane() {
    return lanes.messages(this.context.chatId)
  }

  input({ messageId, peerId, clear }: AcknowledgeMessageContext, db: Db): RpcCall["input"] {
    // As it stands when it first goes out: the one made just before it is answered by then. The same when it goes again.
    this.expected ??= BigInt(this.stored(db)?.acks?.find(({ userId }) => userId === accountUserId(db))?.revision ?? 0)
    return {
      oneofKind: "acknowledgeMessages",
      acknowledgeMessages: { peerId, messageId: protocolId(messageId), maxId: 0n, clear, expectedRevision: this.expected },
    }
  }

  optimistic(db: Db, auth: AuthStore) {
    const { currentUserId } = auth.getState()
    const message = this.stored(db)
    if (currentUserId == null || !message || message.ackIntents?.some(({ id }) => id === this.intentId)) return
    this.putIntents(db, message, [...(message.ackIntents ?? []), { id: this.intentId, userId: currentUserId, clear: this.context.clear }])
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (result?.oneofKind !== "acknowledgeMessages") throw new Error("invalid")
    if (!lostSince(db, this.context.peerId, asked)) applyAnswer(db, result.acknowledgeMessages.updates)
    this.clearIntent(db)
  }

  failed(_error: unknown, db: Db) {
    this.clearIntent(db)
  }

  cancelled(db: Db) {
    this.clearIntent(db)
  }

  private stored(db: Db): Message | undefined {
    return db.get(db.ref(DbObjectKind.Message, messageKey(this.context.chatId, this.context.messageId)))
  }

  private clearIntent(db: Db) {
    const message = this.stored(db)
    const intents = message?.ackIntents?.filter(({ id }) => id !== this.intentId)
    if (message && intents && intents.length < message.ackIntents!.length) this.putIntents(db, message, intents)
  }

  private putIntents(db: Db, message: Message, intents: AckMutationIntent[]) {
    db.replace({ ...message, ackIntents: intents.length > 0 ? intents : undefined })
  }
}

export const acknowledgeMessage = (context: AcknowledgeMessageContext) => new AcknowledgeMessageTransaction(context)
