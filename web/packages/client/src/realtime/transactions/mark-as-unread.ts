import type { InputPeer, MarkAsUnreadInput, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import { Method } from "@inline-chat/protocol/core"
import type { DialogID } from "@inline/ids"
import type { Db } from "../../database"
import { applyAnswer } from "../updates"
import { markDialog, markHere, settleMark } from "../updates/dialog-state"
import { readStateHeardSince } from "./asked"
import { dialogForPeer } from "./dialog-for-peer"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type MarkAsUnreadContext = {
  peerId?: InputPeer
}

export class MarkAsUnreadTransaction implements Transaction<MarkAsUnreadContext> {
  readonly method = Method.MARK_AS_UNREAD
  readonly kind = Mutation({
    retryAfterTransportLoss: true,
    retryAfterAck: true,
  })
  readonly persistence = {
    type: "mark_as_unread",
    replayPolicy: "idempotent" as const,
  }
  readonly context: MarkAsUnreadContext
  stale = false
  private marked: DialogID | undefined

  constructor(context: MarkAsUnreadContext) {
    this.context = context
  }

  get lane() {
    return lanes.readState(this.context.peerId)
  }

  input(context: MarkAsUnreadContext) {
    const payload: MarkAsUnreadInput = {
      peerId: context.peerId,
    }

    const input: RpcCall["input"] = { oneofKind: "markAsUnread", markAsUnread: payload }
    return input
  }

  optimistic(db: Db) {
    if (!this.context.peerId) return
    const dialog = dialogForPeer(db, this.context.peerId)
    if (!dialog) return
    this.marked = dialog.id
    markHere(db, dialog, true, this)
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "markAsUnread") {
      throw new Error("invalid")
    }

    if (settleMark(db, this.marked, this)) return
    this.stale = readStateHeardSince(db, this.context.peerId, asked)
    if (this.stale) return
    applyAnswer(db, result.markAsUnread.updates)
    // The server has it marked now, also when it says nothing, having it marked before.
    const dialog = this.context.peerId && dialogForPeer(db, this.context.peerId)
    if (dialog) markDialog(db, dialog, true)
  }

  failed(_error: unknown, db: Db) {
    settleMark(db, this.marked, this)
  }
}

export const markAsUnread = (context: MarkAsUnreadContext) => new MarkAsUnreadTransaction(context)
