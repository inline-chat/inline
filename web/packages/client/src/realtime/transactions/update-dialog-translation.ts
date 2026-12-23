import { Method, type InputPeer, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { Db } from "../../database"
import { applyAnswer } from "../updates"
import { dialogHeardSince } from "./asked"
import { prepareDialogField, rollbackDialogField, setDialogField, type DialogFieldContext } from "./dialog-field"
import { lanes } from "./lanes"
import { Mutation, type Transaction } from "./transaction"

export type UpdateDialogTranslationContext = DialogFieldContext<"translationEnabled"> & {
  peerId: InputPeer
  enabled: boolean
}

/**
 * `UPDATE_DIALOG_TRANSLATION`: an explicit target state, so a retry is
 * harmless. Not in the realtime outbox's registry: the core host keeps it
 * durable itself (`host/durable.ts`).
 */
export class UpdateDialogTranslationTransaction implements Transaction<UpdateDialogTranslationContext> {
  readonly method = Method.UPDATE_DIALOG_TRANSLATION
  readonly kind = Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })

  stale = false

  constructor(readonly context: UpdateDialogTranslationContext) {}

  get lane() {
    return lanes.dialog(this.context.peerId)
  }

  input(context: UpdateDialogTranslationContext): RpcCall["input"] {
    return {
      oneofKind: "updateDialogTranslation",
      updateDialogTranslation: { peerId: context.peerId, enabled: context.enabled, importLegacyEnabled: false },
    }
  }

  prepare(db: Db) {
    prepareDialogField(db, this.context, "translationEnabled")
  }

  optimistic(db: Db) {
    this.prepare(db)
    setDialogField(db, this.context.peerId, "translationEnabled", this.context.enabled)
  }

  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number) {
    if (!result || result.oneofKind !== "updateDialogTranslation") throw new Error("invalid")
    this.stale = dialogHeardSince(db, this.context.peerId, asked, ["translationEnabled"])
    if (!this.stale) applyAnswer(db, result.updateDialogTranslation.updates)
  }

  failed(_error: unknown, db: Db) {
    rollbackDialogField(db, this.context, "translationEnabled", this.context.enabled)
  }
}

export const updateDialogTranslation = (context: UpdateDialogTranslationContext) =>
  new UpdateDialogTranslationTransaction(context)
