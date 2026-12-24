import type { Transaction } from "./transaction"
import type { TransactionId } from "./transaction-id"

export type TransactionWrapper = {
  id: TransactionId
  date: Date
  transaction: Transaction
  /** The changes there were here when it went out last (`changeRevision`). */
  asked?: number
}

export const wrapTransaction = (transaction: Transaction, id: TransactionId, date = new Date()): TransactionWrapper => ({
  id,
  date,
  transaction,
})
