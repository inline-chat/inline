import { Method, type RpcCall, type RpcResult } from "@inline-chat/protocol/core"
import type { Db } from "../../database"
import type { UserSettings } from "../../database/models"
import { applyAnswer } from "../updates/apply-updates"
import {
  beginUserSettingsChange,
  endUserSettingsChange,
  protocolUserSettings,
  readReactionNotifications,
  readUserSettings,
  setReactionNotifications,
  userSettingsKnown,
  wholeUserSettingsChange,
  type UserSettingsPatch,
} from "../updates/settings"
import { lanes } from "./lanes"
import { Mutation, type Readiness, type Transaction } from "./transaction"

export type UpdateUserSettingsContext = {
  patch: UserSettingsPatch
  /** The stored settings before the optimistic patch, for rollback. */
  previous?: UserSettings | null
  previousReactions?: boolean
}

/**
 * `UPDATE_USER_SETTINGS`. The server merges the groups of a change (what a
 * notification group leaves out becomes its default there) and answers with
 * an `updateUserSettings` carrying the whole settings, which replaces the
 * optimistic value. So a change to a notification setting waits until the
 * server has said the others on this connection, and takes them along. Sending
 * the same change twice is harmless, so a lost acknowledgement retries; it is
 * not in the durable outbox.
 */
export class UpdateUserSettingsTransaction
  implements Transaction<UpdateUserSettingsContext>
{
  readonly method = Method.UPDATE_USER_SETTINGS
  readonly kind = Mutation({ retryAfterTransportLoss: true, retryAfterAck: true })
  readonly lane = lanes.settings

  constructor(readonly context: UpdateUserSettingsContext) {}

  readiness(db: Db): Readiness {
    return !this.context.patch.notifications || userSettingsKnown(db) ? "ready" : "waiting"
  }

  input(context: UpdateUserSettingsContext, db: Db): RpcCall["input"] {
    return {
      oneofKind: "updateUserSettings",
      updateUserSettings: { userSettings: protocolUserSettings(wholeUserSettingsChange(db, context.patch)) },
    }
  }

  prepare(db: Db) {
    if (this.context.previous !== undefined) return
    this.context.previous = readUserSettings(db) ?? null
    const reactions = readReactionNotifications(db)
    if (reactions !== undefined) this.context.previousReactions = reactions
  }

  optimistic(db: Db) {
    this.prepare(db)
    beginUserSettingsChange(db, this.context.patch)
  }

  apply(result: RpcResult["result"] | undefined, db: Db) {
    if (!result || result.oneofKind !== "updateUserSettings") {
      throw new Error("invalid")
    }
    endUserSettingsChange(db, this.context.patch)
    applyAnswer(db, result.updateUserSettings.updates)
  }

  failed(_error: unknown, db: Db) {
    if (endUserSettingsChange(db, this.context.patch)) return
    const { previous, previousReactions, patch } = this.context
    if (patch.notifications?.reactions !== undefined) setReactionNotifications(db, previousReactions)
    if (previous) db.replace(previous)
  }

  cancelled(db: Db) {
    this.failed(undefined, db)
  }
}

export const updateUserSettings = (patch: UserSettingsPatch) =>
  new UpdateUserSettingsTransaction({ patch })
