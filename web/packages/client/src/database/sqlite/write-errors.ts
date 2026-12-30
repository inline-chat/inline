/**
 * What a failed write transaction means. The OPFS SAH-pool VFS catches the
 * browser's error in its file methods and gives SQLite a bare I/O code, so
 * the `SQLite3Error` a statement throws never says the disk is full. The VFS
 * does log the original error through SQLite's `config.error` (its own
 * `$error` is private, and cleared by the next file call), so that logger is
 * where a quota failure is seen. A browser that writes short instead of
 * throwing leaves no such error; the storage estimate decides then.
 */

import { Log, type LogRecordSink } from "@inline/log"

const log = new Log("Sqlite")

/** SQLite's log is one for the worker, whatever account it opens: also write it to `sink`. */
export const addSqliteLogSink = (sink: LogRecordSink): (() => void) => log.addRecordSink(sink)

const SQLITE_IOERR = 10
const SQLITE_FULL = 13
/** The pool also answers this when it cannot write a new journal's header. */
const SQLITE_CANTOPEN = 14

/** This close to the quota, an unexplained I/O error is taken for a full disk. */
const QUOTA_MARGIN_BYTES = 4 * 1024 * 1024

/** The disk is full. Named as the browser names it, which is what the core checks for. */
export class InlineSqliteFullError extends Error {
  constructor(options?: ErrorOptions) {
    super("Inline SQLite write failed: storage is full", options)
    this.name = "QuotaExceededError"
  }
}

/** The disk failed for another reason. The write was rolled back and can be tried again. */
export class InlineSqliteIoError extends Error {
  constructor(options?: ErrorOptions) {
    super("Inline SQLite write failed: I/O error", options)
    this.name = "InlineSqliteIoError"
  }
}

let quotaErrors = 0

/** Quota errors the VFS has reported in this worker so far. */
export const vfsQuotaErrorCount = (): number => quotaErrors

/** SQLite's `config.error`: counts quota errors, and logs. */
export const sqliteErrorLog = (...args: unknown[]): void => {
  if (args.some((arg) => (arg as { name?: unknown } | null | undefined)?.name === "QuotaExceededError")) quotaErrors += 1
  log.error("sqlite", { detail: args })
}

const nearQuota = async (): Promise<boolean> => {
  try {
    const { usage, quota } = await navigator.storage.estimate()
    return usage !== undefined && quota !== undefined && quota - usage < QUOTA_MARGIN_BYTES
  } catch {
    return false
  }
}

/** The error to report for a failed write; `quotaErrorsBefore` is the count when its transaction began. */
export const writeFailure = async (error: unknown, quotaErrorsBefore: number): Promise<unknown> => {
  const code = (error as { resultCode?: unknown } | null | undefined)?.resultCode
  if (typeof code !== "number") return error
  // The low byte is the primary code; the rest says which call failed.
  const primary = code & 0xff
  if (primary === SQLITE_FULL) return new InlineSqliteFullError({ cause: error })
  if (primary !== SQLITE_IOERR && primary !== SQLITE_CANTOPEN) return error
  const full = quotaErrors > quotaErrorsBefore || (await nearQuota())
  return full ? new InlineSqliteFullError({ cause: error }) : new InlineSqliteIoError({ cause: error })
}
