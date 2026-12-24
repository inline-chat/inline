import type { InputMedia, InputPeer, MessageEntities, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { MessageSendMode, Method } from "@inline-chat/protocol/core"
import type { ChatID, MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { applySentUpdates } from "../updates"
import { lostSince } from "./asked"
import { inThread, toBigInt } from "./helpers"
import type { OutgoingSend } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type SendMediaMessageContext = {
  chatId: ChatID
  peerId: InputPeer
  randomId: bigint
  temporaryMessageId: MessageID
  temporarySendDate: number
  media: InputMedia
  text?: string
  entities?: MessageEntities
  replyToMsgId?: MessageID
  /** One album's photos and videos share it (`SendMessageInput.grouped_id`). */
  groupedId?: bigint
  /** Without notifying the recipients. */
  silent?: boolean
}

/**
 * `SEND_MESSAGE` with uploaded media. The server deduplicates by random ID,
 * so a resend after a lost acknowledgement, a dropped connection or a
 * restart lands once. No optimistic step and no outbox row: the core host
 * commits the optimistic row and keeps the send durable in its own record
 * (`host/attachments.ts`) until the upload it waits for is done.
 */
export class SendMediaMessageTransaction implements Transaction<SendMediaMessageContext> {
  readonly method = Method.SEND_MESSAGE
  readonly kind = Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })
  readonly messageWindowIntent
  readonly outgoing: OutgoingSend

  constructor(readonly context: SendMediaMessageContext) {
    this.outgoing = { chatId: context.chatId, randomId: context.randomId }
    this.messageWindowIntent = { type: "promote-latest" as const, chatId: context.chatId }
  }

  input(context: SendMediaMessageContext): RpcCall["input"] {
    return {
      oneofKind: "sendMessage",
      sendMessage: {
        peerId: context.peerId,
        randomId: context.randomId,
        ...(context.text ? { message: context.text } : {}),
        ...(context.replyToMsgId ? { replyToMsgId: toBigInt(context.replyToMsgId) } : {}),
        temporarySendDate: BigInt(context.temporarySendDate),
        media: context.media,
        ...(context.entities ? { entities: context.entities } : {}),
        ...(context.groupedId ? { groupedId: context.groupedId } : {}),
        ...(context.silent ? { sendMode: MessageSendMode.MODE_SILENT } : {}),
      },
    }
  }

  inThread(chatId: ChatID) {
    return new SendMediaMessageTransaction(inThread(this.context, chatId))
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "sendMessage") throw new Error("invalid")
    if (!lostSince(db, this.context.peerId, asked)) applySentUpdates(db, result.sendMessage.updates)
  }
}

export const sendMediaMessage = (context: SendMediaMessageContext) => new SendMediaMessageTransaction(context)
