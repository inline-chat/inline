import type { Method, RpcCall, RpcResult } from "@inline-chat/protocol/core"
import type { ChatID } from "@inline/ids"
import type { Db } from "../../database"
import type { AuthStore } from "../../auth"
import type { OutgoingSend } from "./lanes"
import type { TransactionError } from "./transaction-errors"

export type QueryConfig = {}

export type MutationConfig = {
  transient?: boolean
  /**
   * Retry after the RPC was handed to the transport but no server ACK arrived.
   * This is only safe for queries or mutations with a server-enforced
   * idempotency identity.
   */
  retryAfterTransportLoss?: boolean
  /**
   * Retry after the server ACKed the RPC but its result was lost.
   * This is a stronger ambiguity boundary than retryAfterTransportLoss.
   */
  retryAfterAck?: boolean
}

export type TransactionKind =
  | { kind: "query"; config: QueryConfig }
  | { kind: "mutation"; config: MutationConfig }

export const Query = (config: QueryConfig = {}): TransactionKind => ({
  kind: "query",
  config,
})

export const Mutation = (config: MutationConfig = {}): TransactionKind => ({
  kind: "mutation",
  config,
})

export type TransactionBlocker = {
  type: "chatCreated"
  chatId: ChatID
}

export type TransactionBlockerState =
  | "blocked"
  | "satisfied"
  | "failed"

export const chatCreatedBlocker = (
  chatId: ChatID,
): TransactionBlocker => ({ type: "chatCreated", chatId })

export interface Transaction<Context = unknown> {
  readonly method: Method
  readonly kind: TransactionKind
  readonly context: Context
  readonly persistence?: {
    type: string
    /**
     * Persisted transactions may be restored after any crash point, including
     * after the server committed the mutation. Only replay-safe mutations can
     * opt into the durable outbox.
     */
    replayPolicy: "idempotent"
  }
  /** Dependencies that must be satisfied before this transaction is sent. */
  readonly blockers?: readonly TransactionBlocker[]
  /** Set on a message: it waits for the ones accepted before it in its chat (`Lanes`). */
  readonly outgoing?: OutgoingSend
  /** Set on a change: it waits for the earlier ones of the same thing (`lanes`). */
  readonly lane?: string
  /**
   * The chat whose history gets a record of it that neither the answer nor a
   * push tells this session of: once answered, the history is read.
   */
  readonly recordedIn?: ChatID
  /**
   * Set by `apply`: what is here is newer than the answer, or may be, and the
   * answer was left out. A read is made again (`readFresh`). After a change the
   * account's history is read, which has it in its place.
   */
  readonly stale?: boolean
  /** Dependencies made durable by a successful apply. */
  readonly satisfiedBlockersOnSuccess?: readonly TransactionBlocker[]
  /** Capture owner-local ordering state before this execution is queued. */
  beforeExecute?: (db: Db) => void
  /**
   * Update non-durable owner state only after the database recipe commits.
   * This hook must not throw and must not perform network or storage work.
   */
  afterCommit?: (
    result: RpcResult["result"] | undefined,
    db: Db,
  ) => void
  /** Resident-window policy applied after local durable acceptance. */
  readonly messageWindowIntent?: {
    type: "promote-latest"
    chatId: ChatID
  }

  input(context: Context): RpcCall["input"]
  /**
   * Synchronous preflight run inside the same database recipe, before the
   * durable outbox snapshots `context`. Use it only to capture rollback or
   * dependency state needed by optimistic/failure handling.
   */
  prepare?: (db: Db, auth: AuthStore) => void
  /**
   * Synchronous cache recipe. RealtimeClient commits this together with
   * durable outbox completion in one database transaction. `asked`: the
   * changes there were here when the call went out (`changeRevision`).
   */
  apply(result: RpcResult["result"] | undefined, db: Db, asked?: number): void

  /**
   * Synchronous cache recipe committed atomically with durable transaction
   * metadata. Network or other async work does not belong in this hook.
   */
  optimistic?: (db: Db, auth: AuthStore) => void
  failed?: (error: TransactionError, db: Db, auth: AuthStore) => void
  cancelled?: (db: Db, auth: AuthStore) => void
  describe?: () => string
}

export type LocalTransactionContext = {
  auth: AuthStore
  db: Db
  stopRealtime: () => Promise<void>
}

export interface LocalTransaction<Context = unknown> extends Transaction<Context> {
  readonly localOnly: true
  runLocal(context: LocalTransactionContext): Promise<void>
}
