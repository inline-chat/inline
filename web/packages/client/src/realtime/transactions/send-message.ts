import type { InputPeer, MessageEntities, RpcCall, RpcResult, SendMessageInput } from "@inline-chat/protocol/core"
import { MessageSendMode, Method } from "@inline-chat/protocol/core"
import type { ChatID, MessageID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind, messageKey, MessageSendingStatus } from "../../database/models"
import type { AuthStore } from "../../auth"
import { applySentUpdates } from "../updates"
import { lostSince } from "./asked"
import { Mutation, type Transaction } from "./transaction"
import { generateTempId, inThread, randomPositiveInt64, toBigInt } from "./helpers"
import type { OutgoingSend } from "./lanes"

export type SendMessageContext = {
  text?: string
  peerId?: InputPeer
  chatId: ChatID
  replyToMsgId?: MessageID
  isSticker?: boolean
  entities?: MessageEntities
  randomId?: bigint
  temporaryMessageId?: MessageID
  temporarySendDate?: number
  /** Without notifying the recipients (`MessageSendMode.MODE_SILENT`). */
  silent?: boolean
  /** A Nudge: the text is its emoji. */
  nudge?: boolean
}

export class SendMessageTransaction implements Transaction<SendMessageContext> {
  readonly method = Method.SEND_MESSAGE
  readonly kind = Mutation({
    retryAfterTransportLoss: true,
    retryAfterAck: true,
  })
  readonly persistence = {
    type: "send_message",
    replayPolicy: "idempotent" as const,
  }
  readonly messageWindowIntent
  readonly context: SendMessageContext
  readonly outgoing: OutgoingSend

  constructor(context: SendMessageContext) {
    const randomId = context.randomId ?? randomPositiveInt64()
    this.outgoing = { chatId: context.chatId, randomId }
    this.context = {
      ...context,
      randomId,
      temporaryMessageId: context.temporaryMessageId ?? generateTempId(),
      temporarySendDate:
        context.temporarySendDate ?? Math.floor(Date.now() / 1000),
    }
    this.messageWindowIntent = {
      type: "promote-latest" as const,
      chatId: this.context.chatId,
    }
  }

  input(context: SendMessageContext) {
    const payload: SendMessageInput = {
      peerId: context.peerId,
      randomId: context.randomId,
      message: context.text ?? undefined,
      replyToMsgId: toBigInt(context.replyToMsgId),
      temporarySendDate: toBigInt(context.temporarySendDate),
      isSticker: context.isSticker,
      entities: context.entities,
      ...(context.silent ? { sendMode: MessageSendMode.MODE_SILENT } : {}),
      ...(context.nudge ? { media: { media: { oneofKind: "nudge", nudge: {} } } } : {}),
    }

    const input: RpcCall["input"] = { oneofKind: "sendMessage", sendMessage: payload }
    return input
  }

  inThread(chatId: ChatID) {
    return new SendMessageTransaction(inThread(this.context, chatId))
  }

  optimistic(db: Db, auth: AuthStore) {
    const currentUserId = auth.getState().currentUserId
    if (currentUserId == null) return

    const messageId = this.context.temporaryMessageId ?? generateTempId()
    const sendDate =
      this.context.temporarySendDate ?? Math.floor(Date.now() / 1000)

    db.insert({
      kind: DbObjectKind.Message,
      id: messageKey(this.context.chatId, messageId),
      messageId,
      randomId: this.context.randomId,
      fromId: currentUserId,
      chatId: this.context.chatId,
      message: this.context.text,
      out: true,
      date: sendDate,
      replyToMsgId: this.context.replyToMsgId,
      isSticker: this.context.isSticker,
      entities: this.context.entities,
      ...(this.context.silent ? { sendMode: MessageSendMode.MODE_SILENT } : {}),
      ...(this.context.nudge ? { media: { media: { oneofKind: "nudge", nudge: {} } } } : {}),
      status: MessageSendingStatus.Sending,
    })

    const chatRef = db.ref(DbObjectKind.Chat, this.context.chatId)
    const chat = db.get(chatRef)
    if (chat) {
      db.update({ ...chat, lastMsgId: messageId, date: sendDate })
    }
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "sendMessage") {
      throw new Error("invalid")
    }

    if (!lostSince(db, this.context.peerId, asked)) applySentUpdates(db, result.sendMessage.updates)
  }

  /** Whether its message is still in the chat. */
  isStored(db: Db) {
    const messageId = this.context.temporaryMessageId
    return messageId != null && db.get(db.ref(DbObjectKind.Message, messageKey(this.context.chatId, messageId))) != null
  }

  failed(_error: unknown, db: Db, _auth: AuthStore) {
    const messageId = this.context.temporaryMessageId
    if (messageId == null) return
    const ref = db.ref(DbObjectKind.Message, messageKey(this.context.chatId, messageId))
    const message = db.get(ref)
    if (message) {
      db.update({
        ...message,
        status: MessageSendingStatus.Failed,
      })
    }
  }

  cancelled(db: Db, _auth: AuthStore) {
    const messageId = this.context.temporaryMessageId
    if (messageId == null) return
    db.delete(db.ref(DbObjectKind.Message, messageKey(this.context.chatId, messageId)))
  }
}

export const sendMessage = (context: SendMessageContext) => new SendMessageTransaction(context)
