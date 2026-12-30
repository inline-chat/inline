/**
 * Settings intents: account settings and per-dialog state.
 *
 * Durable through the realtime outbox (its registry restores them):
 * `setDialogFollow` (`update_dialog_follow_mode`), `setDialogPinned`,
 * `moveDialog` and `restoreDialog` (`update_dialog_order`), `markUnread`
 * (`mark_as_unread`).
 *
 * Durable through host records (`durable.ts`), because their transactions
 * are new and the outbox registry does not know them: `updateUserSettings`,
 * `setDialogNotifications`, `setDialogArchived`, `setDialogTranslation`, `readAll`.
 *
 * Every one is replay-safe on the server (a target state or a max), retried
 * after a lost acknowledgement or a dropped connection, and `accepted` only
 * after the commit that holds it and its optimistic rows.
 */
import type { Intent, IntentResult, TxId } from "@inline/core-protocol"
import type { AuthStore } from "../auth"
import type { Db } from "../database"
import type { RealtimeClient } from "../realtime/realtime"
import {
  markAsUnread,
  updateDialogFollowMode,
  updateDialogOpen,
  updateDialogOrder,
  updateUserSettings,
  TransactionFailure,
  type Transaction,
} from "../realtime/transactions"
import { readDialog, ReadDialogTransaction } from "../realtime/transactions/read-dialog"
import {
  updateDialogArchived,
  UpdateDialogArchivedTransaction,
  type UpdateDialogArchivedContext,
} from "../realtime/transactions/update-dialog-archived"
import {
  updateDialogTranslation,
  UpdateDialogTranslationTransaction,
  type UpdateDialogTranslationContext,
} from "../realtime/transactions/update-dialog-translation"
import {
  updateDialogNotificationSettings,
  UpdateDialogNotificationSettingsTransaction,
  type UpdateDialogNotificationSettingsContext,
} from "../realtime/transactions/update-dialog-notification-settings"
import {
  UpdateUserSettingsTransaction,
  type UpdateUserSettingsContext,
} from "../realtime/transactions/update-user-settings"
import { endUserSettingsChange } from "../realtime/updates/settings"
import { dialogPlace, formerPlace } from "./dialog-place"
import { commitHostWork, sendHostWork, type HostRecordPayload } from "./durable"
import { rejectionReason } from "./errors"
import { inputPeerForChat } from "./peers"

export type SettingsIntent = Extract<
  Intent,
  {
    kind:
      | "updateUserSettings"
      | "setDialogNotifications"
      | "setDialogFollow"
      | "setDialogPinned"
      | "moveDialog"
      | "restoreDialog"
      | "setDialogArchived"
      | "setDialogTranslation"
      | "markUnread"
      | "readAll"
  }
>

export type SettingsAccount = {
  readonly db: Db
  readonly auth: AuthStore
  readonly realtime: RealtimeClient
  /** Read the account's settings when a change waits for them. */
  readSettings?(): void
}

type Report = (result: IntentResult) => void

/** Rebuild a host record's transaction after a restart. */
export const decodeSettingsRecord = (payload: HostRecordPayload): Transaction | undefined => {
  const context = payload.context as never
  switch (payload.kind) {
    case "userSettings":
      return new UpdateUserSettingsTransaction(context as UpdateUserSettingsContext)
    case "dialogNotifications":
      return new UpdateDialogNotificationSettingsTransaction(context as UpdateDialogNotificationSettingsContext)
    case "dialogArchived":
      return new UpdateDialogArchivedTransaction(context as UpdateDialogArchivedContext)
    case "dialogTranslation":
      return new UpdateDialogTranslationTransaction(context as UpdateDialogTranslationContext)
    case "readAll":
      return new ReadDialogTransaction(context)
    default:
      return undefined
  }
}

const failureKind = (error: unknown) => (error instanceof TransactionFailure ? error.kind : "ambiguous-result")

const rejected = (tx: TxId, error: unknown): IntentResult => ({
  tx,
  status: "rejected",
  reason: rejectionReason(error),
})

const outcome = (tx: TxId, error: unknown): IntentResult => {
  switch (failureKind(error)) {
    case "rpc-error":
      return { tx, status: "rejected", reason: "server" }
    case "invalid":
    case "dependency-failed":
      return { tx, status: "rejected", reason: "invalid" }
    default:
      return { tx, status: "uncertain" }
  }
}

/** Commit a host record and its optimistic rows (`accepted`), then send. */
const runHostDurable = async (
  account: SettingsAccount,
  tx: TxId,
  kind: string,
  transaction: Transaction,
  report: Report,
  now: number,
) => {
  let recordId: string
  try {
    recordId = (await commitHostWork(account, tx, [{ kind, transaction }], now))[0]!
  } catch (error) {
    if (transaction instanceof UpdateUserSettingsTransaction) endUserSettingsChange(account.db, transaction.context.patch)
    report(rejected(tx, error))
    return
  }
  report({ tx, status: "accepted" })
  if (kind === "userSettings") account.readSettings?.()
  try {
    await sendHostWork(account.realtime, transaction, recordId)
    report({ tx, status: "confirmed" })
  } catch (error) {
    report(outcome(tx, error))
  }
}

/** Through the realtime outbox: `accepted` after its commit. */
const runOutbox = async (account: SettingsAccount, tx: TxId, transaction: Transaction, report: Report) => {
  let accepted = false
  try {
    await account.realtime.execute(transaction, {
      onAccepted: () => {
        accepted = true
        report({ tx, status: "accepted" })
      },
    })
    report({ tx, status: "confirmed" })
  } catch (error) {
    report(accepted ? outcome(tx, error) : rejected(tx, error))
  }
}

export const runSettingsIntent = async (
  account: SettingsAccount,
  tx: TxId,
  intent: SettingsIntent,
  report: Report,
  now: number,
): Promise<void> => {
  if (intent.kind === "updateUserSettings") {
    return runHostDurable(account, tx, "userSettings", updateUserSettings({ ...intent.patch }), report, now)
  }
  const peerId = inputPeerForChat(account.db, intent.chatId)
  switch (intent.kind) {
    case "setDialogNotifications": {
      const mode = intent.mode === "default" ? undefined : intent.mode
      return runHostDurable(
        account,
        tx,
        "dialogNotifications",
        updateDialogNotificationSettings({ peerId, ...(mode ? { mode } : {}) }),
        report,
        now,
      )
    }
    case "setDialogArchived":
      return runHostDurable(
        account,
        tx,
        "dialogArchived",
        updateDialogArchived({ peerId, archived: intent.archived }),
        report,
        now,
      )
    case "setDialogTranslation":
      return runHostDurable(
        account,
        tx,
        "dialogTranslation",
        updateDialogTranslation({ peerId, enabled: intent.enabled }),
        report,
        now,
      )
    case "readAll":
      return runHostDurable(account, tx, "readAll", readDialog({ peerId, ...(intent.keepActivity ? { keepActivity: true } : {}) }), report, now)
    case "setDialogFollow":
      return runOutbox(account, tx, updateDialogFollowMode({ peerId, selection: intent.mode }), report)
    case "setDialogPinned":
      return runOutbox(account, tx, updateDialogOrder({ peerId, pinned: intent.pinned }), report)
    case "moveDialog": {
      const place = dialogPlace(account.db, intent)
      if (!place) return report({ tx, status: "rejected", reason: "invalid" })
      return runOutbox(account, tx, updateDialogOrder({ peerId, ...place }), report)
    }
    case "restoreDialog": {
      const place = formerPlace(account.db, intent)
      // Its place is not known: on top, as a chat that is opened.
      return runOutbox(account, tx, place ? updateDialogOrder({ peerId, ...place }) : updateDialogOpen({ peerId, open: true }), report)
    }
    case "markUnread":
      return runOutbox(account, tx, markAsUnread({ peerId }), report)
  }
}
