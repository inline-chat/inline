/**
 * Work the server cannot take twice (edits, deletes, reactions, pins,
 * forwards), and acks, which show as reactions do, done while there is no connection. It is kept on this device
 * until the moment it goes out, so closing the app does not lose it.
 *
 * One host record (`durable.ts`) for each, committed before it is accepted.
 * The record goes in a commit of its own right before the call is handed to
 * the connection: from then on the server may have it, and nothing sends it
 * again. The next start runs what is left as the same intent, under the same
 * transaction ID and in the order it was accepted.
 */
import type { RpcResult } from "@inline-chat/protocol/core"
import type { Intent, TxId } from "@inline/core-protocol"
import { messageKey } from "../database/models"
import type { Db } from "../database"
import { TransactionErrors, TransactionFailure, type Transaction } from "../realtime/transactions"
import type { PinMessageContext } from "../realtime/transactions/pin-message"
import {
  deleteHostRecord,
  hostRecordPayload,
  hostRecords,
  hostSend,
  newHostRecordId,
  writeHostRecord,
  type HostRecordOwner,
  type HostRecordPayload,
} from "./durable"

const WAITING = "waiting"

export type WaitingIntent = Extract<
  Intent,
  { kind: "editText" | "deleteMessages" | "react" | "acknowledge" | "forwardMessages" | "pinMessage" }
>

/** The pins there were before a pin made here, to go back to if the server refuses it. */
type PinsBefore = Pick<PinMessageContext, "previousPinnedMessageIds" | "optimisticPinnedMessageIds">

type WaitingContext = { intent: WaitingIntent; pins?: PinsBefore }

/** What an earlier session accepted and never sent. */
export type KeptWork = {
  readonly id: string
  readonly at: number
  readonly tx: TxId
  readonly intent: WaitingIntent
  readonly pins?: PinsBefore
}

export const keptWork = (db: Db): KeptWork[] =>
  hostRecords(db).flatMap((record) => {
    const payload = hostRecordPayload(record)
    if (payload?.kind !== WAITING || payload.tx === undefined) return []
    return [{ id: record.id, at: record.createdAt, tx: payload.tx, ...(payload.context as WaitingContext) }]
  })

/** The messages kept work shows on: read from the disk before it runs. */
export const messagesOf = ({ intent }: KeptWork) =>
  (intent.kind === "forwardMessages" || intent.kind === "deleteMessages" ? intent.messageIds : [intent.messageId]).map((id) =>
    messageKey(intent.chatId, id),
  )

const pinsBefore = ({ context }: Transaction): { pins?: PinsBefore } => {
  const { previousPinnedMessageIds, optimisticPinnedMessageIds } = context as PinsBefore
  return previousPinnedMessageIds === undefined
    ? {}
    : { pins: { previousPinnedMessageIds, ...(optimisticPinnedMessageIds ? { optimisticPinnedMessageIds } : {}) } }
}

/** Run it: at once with a connection, else kept until there is one. Resolves and rejects as `execute` does. */
export const sendOrKeep = async (
  { db, auth, realtime }: HostRecordOwner,
  transaction: Transaction,
  { tx, intent, now, kept, onAccepted }: {
    tx: TxId
    intent: WaitingIntent
    now: number
    kept?: KeptWork | undefined
    onAccepted?: () => void
  },
): Promise<RpcResult["result"] | undefined> => {
  const options = onAccepted ? { onAccepted } : {}
  if (!kept && (realtime.connectionState === "connected" || transaction.persistence)) {
    return await realtime.execute(transaction, options)
  }
  const id = kept?.id ?? newHostRecordId(WAITING, now)
  let record: { payload: HostRecordPayload; at: number } | undefined
  try {
    await db.commit(() => {
      const at = realtime.admit(id, transaction, kept?.at)
      transaction.prepare?.(db, auth)
      record = { payload: { kind: WAITING, tx, context: { intent, ...pinsBefore(transaction) } }, at }
      if (!kept) writeHostRecord(db, id, record.payload, at)
      transaction.optimistic?.(db, auth)
    })
  } catch (error) {
    // Kept already: it goes out all the same.
    if (!kept) {
      realtime.settle(id, transaction)
      transaction.failed?.(TransactionErrors.invalid(), db, auth)
      throw new TransactionFailure(TransactionErrors.invalid(), { cause: error })
    }
  }
  onAccepted?.()
  const send = hostSend(transaction, id, {
    leaves: (store) => deleteHostRecord(store, id),
    comesBack: (store) => {
      if (record) writeHostRecord(store, id, record.payload, record.at)
    },
  })
  return await realtime.execute(send, { id })
}
