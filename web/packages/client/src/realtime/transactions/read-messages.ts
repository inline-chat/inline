import type {
  InputPeer,
  ReadMessagesInput,
  RpcCall,
  RpcResult,
  Update,
} from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import {
  compareInlineIds,
  messageId,
  protocolId,
  type ChatID,
  type DialogID,
  type MessageID,
} from "@inline/ids"
import type { Db } from "../../database"
import { certifiedReadMaxId } from "../../database/history-coverage"
import { DbObjectKind } from "../../database/models"
import { TransactionErrors, TransactionFailure } from "./transaction-errors"
import { applyAnswer } from "../updates"
import { markDialog, markHere, settleMark } from "../updates/dialog-state"
import { readHere, readOnServer, refuseRead, settleRead } from "../updates/own-reads"
import { countMoment, countPastRead, countsTheSame, storedMessageCounts, type CountMoment } from "../updates/unread-count"
import { readStateHeardSince } from "./asked"
import { dialogForPeer } from "./dialog-for-peer"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type ReadMessagesContext = {
  peerId: InputPeer
  maxId?: MessageID
  /** What the server had before, for when it refuses this after a restart. */
  before?: { readMaxId?: MessageID; unreadCount?: number }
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
  stale = false
  private marked: DialogID | undefined
  /** The count when this was read: a message that came since may not be in the server's. */
  private counted: CountMoment | undefined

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
    const { readMaxId, unreadCount } = readOnServer(db, dialog)
    this.context = { ...this.context, before: { readMaxId, unreadCount } }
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
    this.counted = countMoment(db, dialog.chatId)
    const known = maxId == null || readMaxId == null ? 0 : countPastRead(db, dialog.chatId, readMaxId)
    const read = {
      ...dialog,
      readMaxId,
      unreadCount:
        known ??
        (dialog.unreadCount && Math.max(0, dialog.unreadCount - passedInWindow(db, dialog.chatId, dialog.readMaxId, readMaxId))),
    }
    this.marked = dialog.id
    if (dialog.unreadMark) {
      markHere(db, read, false, this)
    } else {
      db.replace({ ...read, unreadMark: false })
    }
    const { before } = this.context
    // Spelled out: the disk leaves out what is not set.
    readHere(db, dialog, read, this, before && { ...dialog, readMaxId: before.readMaxId, unreadCount: before.unreadCount })
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "readMessages") {
      throw new Error("invalid")
    }
    const { updates } = result.readMessages
    const markedAgain = settleMark(db, this.marked, this)
    settleRead(db, this.marked, this)
    this.stale = !applyReadAnswer(db, this.context.peerId, updates, { asked, markedAgain })
    // The frontier is where `optimistic` put it, so the update itself changed nothing. Its count is the exact one for
    // a part of the messages, which `optimistic` could only estimate. When a message came since, it does not say
    // whether that one is in it: the count is what is known here by now. Without that, or when the two are not the
    // same, the account's history comes with one that says.
    for (const { update } of updates) {
      if (update.oneofKind !== "updateReadMaxId") continue
      const dialog = dialogForPeer(db, this.context.peerId)
      if (!dialog?.readMaxId || dialog.readMaxId !== messageId(update.updateReadMaxId.readMaxId)) continue
      const exact = this.counted && countsTheSame(db, dialog.chatId, this.counted)
      const theirs = update.updateReadMaxId.unreadCount
      const unreadCount = countPastRead(db, dialog.chatId, dialog.readMaxId) ?? (exact ? theirs : undefined)
      if (unreadCount !== theirs) this.stale = true
      if (unreadCount !== undefined && unreadCount !== dialog.unreadCount) db.update({ ...dialog, unreadCount })
    }
  }

  failed(_error: unknown, db: Db) {
    settleMark(db, this.marked, this)
    refuseRead(db, this.marked, this)
  }
}

/**
 * The answer to a read of this device. The server took a mark as unread away
 * with the read, and does not always say so; one that is here is older. Unless
 * it was made here since, and is still to be answered: then it stays. Or it
 * came while the read was on its way: false then, and nothing of the answer is
 * taken, since it does not say which of the two was last.
 */
export const applyReadAnswer = (
  db: Db,
  peer: InputPeer,
  updates: Update[],
  { asked, markedAgain }: { asked: number | undefined; markedAgain: boolean },
): boolean => {
  if (readStateHeardSince(db, peer, asked)) return false
  const own = markedAgain ? dialogForPeer(db, peer)?.unreadMark : undefined
  applyAnswer(db, updates)
  const dialog = dialogForPeer(db, peer)
  if (!dialog) return true
  if (!markedAgain) {
    if (updates.some(({ update }) => update.oneofKind === "updateReadMaxId")) markDialog(db, dialog, false)
  } else if (dialog.unreadMark !== own) db.update({ ...dialog, unreadMark: own })
  return true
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
