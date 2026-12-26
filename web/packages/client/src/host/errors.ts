import type { IntentRejection } from "@inline/core-protocol"
import { hasErrorNamed } from "../error-named"
import { TransactionFailure } from "../realtime/transactions"

export { hasErrorNamed }

/** Why an intent was refused before it was accepted: the disk and the core's state are never the user's input. */
export const rejectionReason = (error: unknown): IntentRejection => {
  if (hasErrorNamed(error, "QuotaExceededError")) return "storageFull"
  const kind = error instanceof TransactionFailure ? error.kind : undefined
  if (kind === "stopped" || hasErrorNamed(error, "InlineSqliteIoError")) return "unavailable"
  if (kind === "not-connected") return "offline"
  return "invalid"
}
