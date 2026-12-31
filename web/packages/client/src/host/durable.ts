/**
 * The host's own durable intents: replay-safe server operations whose
 * transactions the realtime outbox's registry (`transaction-registry.ts`,
 * owned elsewhere) does not know, so the realtime client could not restore
 * them after a restart.
 *
 * A host record is a `pending_transaction` row of type `host_intent`. It is
 * written with status `failed`, which the realtime client never restores or
 * runs (it restores only `pending` rows, and resends only failed
 * `send_message` rows), so the host alone owns it; its real state is in the
 * payload. Nothing new in the schema.
 *
 * - Accept: one commit holds the record, the transaction's `prepare` and
 *   its optimistic rows (invariant 2). `accepted` follows that commit.
 * - Send: the transaction runs through the realtime client without its
 *   optimistic step (already committed) and without `persistence`; its
 *   `apply` deletes the record in the same commit as the server's result, its
 *   `failed` rolls back and deletes it. Retries after a lost acknowledgement
 *   or a dropped connection come from the transaction's mutation config.
 * - Restart: `pendingHostWork` rebuilds each record's transaction from the
 *   stored context. The realtime client restores them with its outbox: their
 *   optimistic step runs again (idempotent) and they are sent again. The
 *   server operations here are replay-safe.
 */
import type { RpcResult } from "@inline-chat/protocol/core"
import type { ChatID } from "@inline/ids"
import type { Db } from "../database"
import { DbObjectKind, type PendingTransaction } from "../database/models"
import { DbQueryPlanType } from "../database/types"
import type { PendingWork, RealtimeClient } from "../realtime/realtime"
import type { Transaction, TransactionError } from "../realtime/transactions"
import type { AuthStore } from "../auth"

export const HOST_RECORD_TYPE = "host_intent"

/**
 * A record that only names the UI's transaction ID of a `sendText` in the
 * realtime outbox (`MessageRow.tx`). Context `{ chatId, clientKey }`. It is
 * never sent; it goes once its send leaves the outbox.
 */
export const SEND_TX_RECORD = "sendTx"

export type HostRecordPayload = {
  /** What the record is for; the host's own registry decodes it. */
  kind: string
  /** The UI's transaction ID, so a re-posted intent finds its record. */
  tx?: string
  /** The transaction's context after `prepare` (previous values for rollback). */
  context: unknown
  /** Free-form state of a multi-step record (media sends). */
  state?: unknown
}

let sequence = 0

export const newHostRecordId = (kind: string, now: number) =>
  `host:${kind}:${now.toString(36)}:${(sequence = (sequence + 1) % 1_000_000).toString(36)}:${Math.floor(
    Math.random() * 1e9,
  ).toString(36)}`

export const hostRecords = (db: Db): PendingTransaction[] =>
  db
    .queryCollection<DbObjectKind.PendingTransaction, PendingTransaction, DbQueryPlanType.Objects>(
      DbQueryPlanType.Objects,
      DbObjectKind.PendingTransaction,
      (record) => record.type === HOST_RECORD_TYPE,
    )
    .sort((left, right) => left.createdAt - right.createdAt)

export const hostRecordPayload = (record: PendingTransaction | undefined): HostRecordPayload | undefined => {
  const payload = record?.context as HostRecordPayload | undefined
  return payload && typeof payload === "object" && typeof payload.kind === "string" ? payload : undefined
}

export const writeHostRecord = (db: Db, id: string, payload: HostRecordPayload, createdAt: number) => {
  db.replace({
    kind: DbObjectKind.PendingTransaction,
    id,
    type: HOST_RECORD_TYPE,
    // Parked for the realtime client: it restores only `pending` rows.
    status: "failed",
    context: payload,
    createdAt,
  })
}

export const deleteHostRecord = (db: Db, id: string) => {
  const ref = db.ref(DbObjectKind.PendingTransaction, id)
  if (db.get(ref)) db.delete(ref)
}

type HostSendHooks = Pick<Transaction, "leaves" | "comesBack"> & {
  afterApply?: ((result: RpcResult["result"] | undefined, db: Db) => void) | undefined
}

/**
 * The transaction as the realtime client runs it for a host record: no
 * optimistic step (committed with the record), no outbox row, and the
 * record removed with the result or the failure.
 */
export const hostSend = (
  inner: Transaction,
  recordId: string,
  { afterApply, ...passage }: HostSendHooks = {},
): Transaction => ({
  ...passage,
  ...(inner.inThread ? { inThread: (chatId: ChatID) => hostSend(inner.inThread!(chatId), recordId, { afterApply, ...passage }) } : {}),
  method: inner.method,
  kind: inner.kind,
  context: inner.context,
  ...(inner.outgoing ? { outgoing: inner.outgoing } : {}),
  ...(inner.lane === undefined ? {} : { lane: inner.lane }),
  ...(inner.recordedIn === undefined ? {} : { recordedIn: inner.recordedIn }),
  ...(inner.readiness ? { readiness: (db: Db) => inner.readiness!(db) } : {}),
  input: (context, db) => inner.input(context, db),
  get stale() {
    return inner.stale ?? false
  },
  apply: (result, db, asked) => {
    inner.apply(result, db, asked)
    afterApply?.(result, db)
    deleteHostRecord(db, recordId)
  },
  failed: (error: TransactionError, db: Db, auth: AuthStore) => {
    inner.failed?.(error, db, auth)
    // An ambiguous or stopped outcome keeps the record: a restart resends.
    if (error.kind === "rpc-error" || error.kind === "invalid" || error.kind === "dependency-failed") {
      deleteHostRecord(db, recordId)
    }
  },
  describe: () => `host:${inner.method}`,
})

export type HostRecordOwner = {
  readonly db: Db
  readonly auth: AuthStore
  readonly realtime: RealtimeClient
}

/** What one record stores (`HostRecordPayload.kind`) and what it sends. */
export type HostWork = { readonly kind: string; readonly transaction: Transaction }

/**
 * Accept work: one commit with a record for each, their transactions'
 * prepared state and their optimistic rows. Each takes its place among the
 * changes of the same thing in it, as the outbox's own do. The records' IDs,
 * for `sendHostWork`.
 */
export const commitHostWork = async (
  { db, auth, realtime }: HostRecordOwner,
  tx: string,
  work: readonly HostWork[],
  now: number,
): Promise<string[]> => {
  const ids = work.map(({ kind }) => newHostRecordId(kind, now))
  try {
    await db.commit(() => {
      work.forEach(({ kind, transaction }, index) => {
        const id = ids[index]!
        const acceptedAt = realtime.admit(id, transaction)
        transaction.prepare?.(db, auth)
        writeHostRecord(db, id, { kind, tx, context: transaction.context }, acceptedAt)
        transaction.optimistic?.(db, auth)
      })
    })
  } catch (error) {
    work.forEach(({ transaction }, index) => realtime.settle(ids[index]!, transaction))
    throw error
  }
  return ids
}

/** Send what a record holds, after its commit. */
export const sendHostWork = (realtime: RealtimeClient, transaction: Transaction, recordId: string) =>
  realtime.execute(hostSend(transaction, recordId), { id: recordId })

export type HostRecordDecoder = (payload: HostRecordPayload) => Transaction | undefined

/**
 * What the records of an earlier session hold, for the realtime client to
 * restore with its outbox: their optimistic steps run again and they are sent
 * again, in the order everything was accepted. A record without a decoder is
 * left alone (another owner's, or a newer build's).
 */
export function* pendingHostWork(db: Db, decode: HostRecordDecoder): Iterable<PendingWork> {
  for (const record of hostRecords(db)) {
    const payload = hostRecordPayload(record)
    const transaction = payload && decode(payload)
    if (!transaction) continue
    const send = hostSend(transaction, record.id)
    send.optimistic = (store, auth) => transaction.optimistic?.(store, auth)
    yield { id: record.id, transaction: send, acceptedAt: record.createdAt }
  }
}
