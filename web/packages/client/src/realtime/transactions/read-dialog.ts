import { Method, type InputPeer, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { DialogID } from "@inline/ids"
import type { Db } from "../../database"
import { DbObjectKind } from "../../database/models"
import { markHere, noteDialogState, settleMark, type DialogState, type DialogStateField } from "../updates/dialog-state"
import { readHere, readOnServer, readStateOf, refuseRead, settleRead, type ReadState } from "../updates/own-reads"
import { dialogForPeer } from "./dialog-for-peer"
import { applyReadAnswer } from "./read-messages"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

/** `keepActivity`: read to the end without reading mentions and reactions (a hand-set mark cleared at the live end). */
export type ReadDialogContext = {
  peerId: InputPeer
  keepActivity?: boolean
  /** What the server had before, for when it refuses this after a restart. */
  before?: ReadState
}

/**
 * "Mark as Read" from a chat list: `READ_MESSAGES` without `max_id` (the
 * server reads to its latest message) and with `read_activity` (unread
 * mentions and reactions too). Reading is a max, so a retry is harmless. Not
 * in the realtime outbox's registry: the core host keeps it durable itself.
 */
export class ReadDialogTransaction implements Transaction<ReadDialogContext> {
  readonly method = Method.READ_MESSAGES
  readonly kind = Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })

  stale = false
  private marked: DialogID | undefined

  constructor(readonly context: ReadDialogContext) {}

  prepare(db: Db) {
    const dialog = dialogForPeer(db, this.context.peerId)
    if (dialog) this.context.before ??= readStateOf(readOnServer(db, dialog))
  }

  get lane() {
    return lanes.readState(this.context.peerId)
  }

  input(context: ReadDialogContext): RpcCall["input"] {
    return {
      oneofKind: "readMessages",
      readMessages: { peerId: context.peerId, ...(context.keepActivity ? {} : { readActivity: true }) },
    }
  }

  optimistic(db: Db) {
    const dialog = dialogForPeer(db, this.context.peerId)
    if (!dialog) return
    // Another device can have read past what has come here, and one that is still being sent has no ID to read to.
    const last = db.get(db.ref(DbObjectKind.Chat, dialog.chatId))?.lastMsgId
    const activity: DialogState = this.context.keepActivity
      ? {}
      : { unreadMentionsCount: 0, unreadReactionsCount: 0, unreadMentionIds: [], unreadReactionIds: [] }
    noteDialogState(db, dialog, Object.keys(activity) as DialogStateField[])
    const read = {
      ...dialog,
      ...(last != null && BigInt(last) > BigInt(dialog.readMaxId ?? 0) ? { readMaxId: last } : {}),
      unreadCount: 0,
      ...activity,
    }
    this.marked = dialog.id
    markHere(db, read, false, this)
    const { before } = this.context
    readHere(db, dialog, read, this, before && { ...dialog, ...readStateOf(before) })
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "readMessages") throw new Error("invalid")
    const markedAgain = settleMark(db, this.marked, this)
    settleRead(db, this.marked, this)
    this.stale = !applyReadAnswer(db, this.context.peerId, result.readMessages.updates, { asked, markedAgain })
  }

  failed(_error: unknown, db: Db) {
    settleMark(db, this.marked, this)
    refuseRead(db, this.marked, this)
  }
}

export const readDialog = (context: ReadDialogContext) => new ReadDialogTransaction(context)
