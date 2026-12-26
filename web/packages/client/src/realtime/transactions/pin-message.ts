import {
  Method,
  type InputPeer,
  type PinMessageInput,
  type RpcCall,
  type RpcResult,
} from "@inline-chat/protocol/core"
import {
  chatId,
  protocolId,
  type MessageID,
} from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind, type Chat } from "../../database/models"
import { applyAnswer } from "../updates"
import { changedSince, changeRevision } from "../updates/account-context"
import { lostSince } from "./asked"
import { dialogForPeer } from "./dialog-for-peer"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type PinMessageContext = {
  peerId: InputPeer
  messageId: MessageID
  unpin: boolean
  previousPinnedMessageIds?: MessageID[] | null
  optimisticPinnedMessageIds?: MessageID[]
}

const sameIds = (
  left: readonly MessageID[] | undefined,
  right: readonly MessageID[] | undefined,
) => {
  const first = left ?? []
  const second = right ?? []
  return (
    first.length === second.length &&
    first.every((id, index) => id === second[index])
  )
}

const chatForPeer = (db: Db, peerId: InputPeer): Chat | undefined => {
  const exactChatId =
    peerId.type.oneofKind === "chat"
      ? chatId(peerId.type.chat.chatId)
      : dialogForPeer(db, peerId)?.chatId
  return exactChatId == null
    ? undefined
    : db.get(db.ref(DbObjectKind.Chat, exactChatId))
}

/** Web counterpart of InlineKit's `PinMessageTransaction`.
 *
 * Unpin is replay-safe: removing the same exact message again cannot reorder
 * another pin. Pin is deliberately not durable/retried across ambiguity,
 * because the server refreshes `pinnedAt`; replaying an older Pin after a
 * newer pin could incorrectly move the older message back to the front. */
export class PinMessageTransaction
  implements Transaction<PinMessageContext>
{
  readonly method = Method.PIN_MESSAGE
  readonly kind
  readonly persistence
  readonly context: PinMessageContext
  private made: number | undefined

  /** `restored`: from an earlier session, which left the pins as this and the changes after it made them. */
  constructor(context: PinMessageContext, private readonly restored = false) {
    this.context = context
    this.kind = Mutation(
      context.unpin
        ? {
            retryAfterTransportLoss: true,
            retryAfterAck: true,
          }
        : {},
    )
    this.persistence = context.unpin
      ? {
          type: "pin_message",
          replayPolicy: "idempotent" as const,
        }
      : undefined
  }

  get lane() {
    return lanes.pins(this.context.peerId)
  }

  input(context: PinMessageContext) {
    const payload: PinMessageInput = {
      peerId: context.peerId,
      messageId: protocolId(context.messageId),
      unpin: context.unpin,
    }
    const input: RpcCall["input"] = {
      oneofKind: "pinMessage",
      pinMessage: payload,
    }
    return input
  }

  prepare(db: Db) {
    if (
      Object.prototype.hasOwnProperty.call(
        this.context,
        "previousPinnedMessageIds",
      )
    ) {
      return
    }
    const chat = chatForPeer(db, this.context.peerId)
    if (!chat) {
      this.context.previousPinnedMessageIds = null
      return
    }
    const previous = [...(chat.pinnedMessageIds ?? [])]
    this.context.previousPinnedMessageIds = previous
    this.context.optimisticPinnedMessageIds = this.context.unpin
      ? previous.filter((id) => id !== this.context.messageId)
      : [
          this.context.messageId,
          ...previous.filter((id) => id !== this.context.messageId),
        ]
  }

  optimistic(db: Db) {
    this.prepare(db)
    this.made = changeRevision(db)
    if (this.restored || this.context.previousPinnedMessageIds === null) return
    const chat = chatForPeer(db, this.context.peerId)
    if (!chat || !this.context.optimisticPinnedMessageIds) return
    db.replace({
      ...chat,
      pinnedMessageIds: [...this.context.optimisticPinnedMessageIds],
    })
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "pinMessage") {
      throw new Error("invalid")
    }
    if (!lostSince(db, this.context.peerId, asked)) applyAnswer(db, result.pinMessage.updates)
  }

  failed(_error: unknown, db: Db) {
    this.restoreIfCurrent(db)
  }

  cancelled(db: Db) {
    this.restoreIfCurrent(db)
  }

  private restoreIfCurrent(db: Db) {
    const previous = this.context.previousPinnedMessageIds
    const optimistic = this.context.optimisticPinnedMessageIds
    if (previous == null || !optimistic) return
    const chat = chatForPeer(db, this.context.peerId)
    if (!chat || !sameIds(chat.pinnedMessageIds, optimistic)) return
    // An answer that got lost with the connection: the server's own update can have said so before.
    if (changedSince(db, `pins:${chat.id}`, this.made)) return
    db.replace({ ...chat, pinnedMessageIds: [...previous] })
  }
}

export const pinMessage = (context: PinMessageContext, restored = false) =>
  new PinMessageTransaction(context, restored)
