import type { IntentRejection } from "@inline/core-protocol"
import { TransactionFailure } from "../realtime/transactions"

/** A `name` anywhere in an error's cause chain. */
export const hasErrorNamed = (error: unknown, name: string, depth = 0): boolean => {
  if (error == null || typeof error !== "object" || depth > 8) return false
  if ((error as { name?: unknown }).name === name) return true
  if (error instanceof AggregateError && error.errors.some((inner) => hasErrorNamed(inner, name, depth + 1))) {
    return true
  }
  return hasErrorNamed((error as { cause?: unknown }).cause, name, depth + 1)
}

/** Why an intent was refused before it was accepted: the disk and the core's state are never the user's input. */
export const rejectionReason = (error: unknown): IntentRejection => {
  if (hasErrorNamed(error, "QuotaExceededError")) return "storageFull"
  const kind = error instanceof TransactionFailure ? error.kind : undefined
  if (kind === "stopped" || hasErrorNamed(error, "InlineSqliteIoError")) return "unavailable"
  if (kind === "not-connected") return "offline"
  return "invalid"
}
