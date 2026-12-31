export type InlineSqliteUnavailableReason =
  | "worker-required"
  | "opfs-unsupported"
  | "opfs-permission-denied"
  | "wasm-initialization-failed"
  | "opfs-initialization-failed"
  /**
   * Another context still holds this account's storage. The files are intact.
   * Retrying later can succeed; falling back to memory would hide real data.
   */
  | "opfs-busy"

export class InlineSqliteUnavailableError extends Error {
  constructor(
    readonly reason: InlineSqliteUnavailableReason,
    options?: ErrorOptions,
  ) {
    super(`Inline SQLite persistence unavailable: ${reason}`, options)
    this.name = "InlineSqliteUnavailableError"
  }
}

/**
 * True when running without persistence is an honest fallback: the browser
 * cannot keep a replica at all. Never true for a busy or failed pool, where a
 * replica may exist and must not be shadowed by an empty in-memory one.
 */
export const isInlineSqliteStartupFallbackSafe = (
  error: unknown,
): error is InlineSqliteUnavailableError =>
  error instanceof InlineSqliteUnavailableError &&
  (error.reason === "worker-required" ||
    error.reason === "opfs-unsupported" ||
    error.reason === "opfs-permission-denied")

const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

/**
 * What is stored cannot be read, and will not be the next time either. Never
 * true for a full disk, a failed read or files somebody else holds.
 */
export const isDamaged = (error: unknown, depth = 0): boolean => {
  if (error == null || typeof error !== "object" || depth > 8) return false
  const { name, resultCode, cause } = error as { name?: unknown; resultCode?: unknown; cause?: unknown }
  if (name === "InlineSqliteCorruptionError") return true
  const primary = typeof resultCode === "number" ? resultCode & 0xff : undefined
  return primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB || isDamaged(cause, depth + 1)
}

/** SQLite's result code, wherever it is in an error's causes. */
export const sqliteCode = (error: unknown, depth = 0): number | undefined => {
  if (error == null || typeof error !== "object" || depth > 8) return undefined
  const { resultCode, cause } = error as { resultCode?: unknown; cause?: unknown }
  return typeof resultCode === "number" ? resultCode : sqliteCode(cause, depth + 1)
}
