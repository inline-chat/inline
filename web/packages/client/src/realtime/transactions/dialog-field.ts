import type { InputPeer, Method, RpcCall, RpcResult, Update } from "@inline-chat/protocol/core"
import type { Db } from "../../database"
import type { Dialog } from "../../database/models"
import { applyAnswer } from "../updates"
import type { DialogStateField } from "../updates/dialog-state"
import { dialogHeardSince } from "./asked"
import { dialogForPeer } from "./dialog-for-peer"
import {
  applyDialogIntentResult,
  failDialogIntent,
  leaveDialogIntentResult,
  nextDialogIntentId,
  registerDialogIntent,
} from "./dialog-intent"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type DialogFieldContext<K extends keyof Dialog> = {
  peerId: InputPeer
  /** The stored value before the change; `null` when the dialog was not stored. */
  previous?: { value: Dialog[K] | undefined } | null
}

/**
 * One field of a dialog, set to an explicit value, so a retry is harmless.
 * Not in the realtime outbox's registry: the core host keeps it durable
 * itself (`host/durable.ts`).
 */
export abstract class DialogFieldTransaction<K extends DialogStateField, Context extends DialogFieldContext<K>>
  implements Transaction<Context>
{
  abstract readonly method: Method
  readonly kind = Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })
  stale = false
  private readonly change = nextDialogIntentId()

  constructor(
    readonly context: Context,
    private readonly field: K,
    private readonly value: Dialog[K] | undefined,
  ) {}

  abstract input(context: Context): RpcCall["input"]

  /** The updates of its answer; undefined for any other. */
  protected abstract answer(result: RpcResult["result"]): Update[] | undefined

  get lane() {
    return lanes.dialog(this.context.peerId)
  }

  prepare(db: Db) {
    if (this.context.previous !== undefined) return
    const dialog = dialogForPeer(db, this.context.peerId)
    this.context.previous = dialog ? { value: dialog[this.field] } : null
  }

  optimistic(db: Db) {
    this.prepare(db)
    registerDialogIntent(db, this.context.peerId, this.change, [this.field])
    const dialog = dialogForPeer(db, this.context.peerId)
    if (dialog && dialog[this.field] !== this.value) db.replace({ ...dialog, [this.field]: this.value })
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    const updates = result && this.answer(result)
    if (!updates) throw new Error("invalid")
    const { peerId } = this.context
    this.stale = dialogHeardSince(db, peerId, asked, [this.field])
    if (this.stale) leaveDialogIntentResult(db, peerId, this.change, [this.field])
    else applyDialogIntentResult(db, peerId, this.change, [this.field], () => void applyAnswer(db, updates))
  }

  /** The former value comes back while the dialog still shows this one: a later change or notice wins. */
  failed(_error: unknown, db: Db) {
    const { peerId, previous } = this.context
    failDialogIntent(
      db,
      peerId,
      this.change,
      [this.field],
      previous && { [this.field]: previous.value },
      { [this.field]: this.value },
    )
  }
}
