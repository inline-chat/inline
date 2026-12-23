import type {
  InputPeer,
  ReadMessagesInput,
  RpcCall,
  RpcResult,
} from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import {
  compareInlineIds,
  messageId,
  protocolId,
  type ChatID,
  type MessageID,
} from "@inline/ids"
import type { Db } from "../../database"
import { certifiedReadMaxId } from "../../database/history-coverage"
import { DbObjectKind } from "../../database/models"
import { TransactionErrors, TransactionFailure } from "./transaction-errors"
import { applyUpdates } from "../updates"
import { countPastRead, storedMessageCounts } from "../updates/unread-count"
import { dialogForPeer } from "./dialog-for-peer"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type ReadMessagesContext = {
  peerId: InputPeer
  maxId?: MessageID
}

/**
 * Advances a dialog's read boundary. The server applies max(previous, maxId),
 * making this safe to retry after every transport ambiguity and from the
 * durable outbox.
 */
export class ReadMessagesTransaction
  implements Transaction<ReadMessagesContext>
{
  readonly method = Method.READ_MESSAGES
  readonly kind = Mutation({
    retryAfterTransportLoss: true,
    retryAfterAck: true,
  })
  readonly persistence = {
    type: "read_messages",
    replayPolicy: "idempotent" as const,
  }
  context: ReadMessagesContext
  /** The chat's last message when this was read: one that came since is not in the server's count. */
  private lastMsgId: MessageID | undefined

  constructor(context: ReadMessagesContext) {
    this.context = context
  }

  /**
   * Read state never advances across a hole (invariant 5, InlineKit's
   * `certifiedReadMaxID`). Once a chat has certified history, the requested
   * frontier is cut at the first uncertified ID after the current one; the
   * cut value is what is persisted and sent. A chat with no coverage yet
   * (an older replica, nothing paged) is read as asked.
   */
  beforeExecute(db: Db) {
    const maxId = this.context.maxId
    if (maxId == null) return
    const dialog = dialogForPeer(db, this.context.peerId)
    if (!dialog) return
    const ranges = db.historyCoverage(dialog.chatId)
    if (ranges.length === 0) return
    const current = dialog.readMaxId == null ? 0n : BigInt(dialog.readMaxId)
    const requested = BigInt(maxId)
    if (requested <= current) return
    const certified = certifiedReadMaxId(ranges, current, requested)
    if (certified != null) {
      this.context = { ...this.context, maxId: messageId(certified) }
      return
    }
    if (dialog.readMaxId == null) {
      throw new TransactionFailure(TransactionErrors.invalid())
    }
    // Nothing certified past the frontier: keep it where it is.
    this.context = { ...this.context, maxId: dialog.readMaxId }
  }

  get lane() {
    return lanes.readState(this.context.peerId)
  }

  input(context: ReadMessagesContext) {
    const payload: ReadMessagesInput = {
      peerId: context.peerId,
      maxId:
        context.maxId == null
          ? undefined
          : protocolId(context.maxId),
    }
    const input: RpcCall["input"] = {
      oneofKind: "readMessages",
      readMessages: payload,
    }
    return input
  }

  optimistic(db: Db) {
    const dialog = dialogForPeer(db, this.context.peerId)
    if (!dialog) return

    const maxId = this.context.maxId
    const readMaxId =
      maxId != null &&
      (dialog.readMaxId == null ||
        compareInlineIds(maxId, dialog.readMaxId) > 0)
        ? maxId
        : dialog.readMaxId
    this.lastMsgId = db.get(
      db.ref(DbObjectKind.Chat, dialog.chatId),
    )?.lastMsgId
    const known = maxId == null || readMaxId == null ? 0 : countPastRead(db, dialog.chatId, readMaxId)
    db.replace({
      ...dialog,
      readMaxId,
      unreadCount:
        known ??
        (dialog.unreadCount && Math.max(0, dialog.unreadCount - passedInWindow(db, dialog.chatId, dialog.readMaxId, readMaxId))),
      unreadMark: false,
    })
  }

  apply(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "readMessages") {
      throw new Error("invalid")
    }
    const { updates } = result.readMessages
    applyUpdates(db, updates)
    // The frontier is where `optimistic` put it, so the update itself changed nothing. Its count is the exact one for
    // a part of the messages, which `optimistic` could only estimate.
    for (const { update } of updates) {
      if (update.oneofKind !== "updateReadMaxId") continue
      const dialog = dialogForPeer(db, this.context.peerId)
      if (!dialog?.readMaxId || dialog.readMaxId !== messageId(update.updateReadMaxId.readMaxId)) continue
      if (countPastRead(db, dialog.chatId, dialog.readMaxId) !== undefined) continue
      if (db.get(db.ref(DbObjectKind.Chat, dialog.chatId))?.lastMsgId !== this.lastMsgId) continue
      db.update({ ...dialog, unreadCount: update.updateReadMaxId.unreadCount })
    }
  }
}

/** Counted messages an open window shows after `from`, up to `to`. */
const passedInWindow = (db: Db, chatId: ChatID, from: MessageID | undefined, to: MessageID | undefined): number => {
  if (to == null) return 0
  return db.fullChatWindows.keys(chatId).filter((key) => {
    const message = db.get(db.ref(DbObjectKind.Message, key))
    return (
      message != null &&
      storedMessageCounts(message) &&
      compareInlineIds(message.messageId, to) <= 0 &&
      (from == null || compareInlineIds(message.messageId, from) > 0)
    )
  }).length
}

export const readMessages = (context: ReadMessagesContext) =>
  new ReadMessagesTransaction(context)
