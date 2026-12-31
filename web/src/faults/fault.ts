/**
 * What is said about an error outside this device: words that are in this file
 * or in the code (an event, an error's type, a file of the build) and numbers.
 * An error's own text never is, as it can quote a message, a name, a file or
 * an address: `JSON.parse` quotes what it was given, SQLite the statement.
 */

import type { LogRecord, SanitizedLogValue } from "@inline/log"

type Check = (value: SanitizedLogValue) => boolean

const flag: Check = (value) => typeof value === "boolean"
const number: Check = (value) => Number.isSafeInteger(value)
const oneOf = (...words: readonly string[]): Check => (value) => words.includes(value as string)
const bucketKind = oneOf("user", "space", "chat")

/** The log lines that are faults, by event, with the fields that go along. Everything else in a line stays here. */
const FAULTS = new Map(
  Object.entries<Readonly<Record<string, Check>>>({
    "uncaught error": {},
    "unhandled rejection": {},
    "core crashed": {},
    "core failed to start": {},
    "session.start.failed": { outdated: flag, damaged: flag, code: number },
    "session.erase.failed": {},
    "outbox.restore.failed": {},
    "realtime.listener.crashed": {},
    "sync.bucket.stalled": { bucketKind, reason: oneOf("retry-limit", "repair-unavailable") },
    "sync.bucket.commit_failed": { bucketKind, code: number },
    "sync.discovery.crashed": {},
    "transaction.send.invalid": { method: number },
    "transaction.apply.failed": { method: number },
    "transaction.loop.crashed": {},
  }),
)

/** Can come from code that is not ours: an extension's script in the page. */
const UNCAUGHT: ReadonlySet<string> = new Set(["uncaught error", "unhandled rejection"])

/** Being offline, a full disk and stopped work are not faults, wherever they are in an error's causes. */
const NEVER_SENT: ReadonlySet<string> = new Set([
  "AbortError",
  "QuotaExceededError",
  "TransportError",
  "ProtocolClientError:not-connected",
  "ProtocolClientError:stopped",
  "ProtocolClientError:timeout",
  "TransactionFailure:not-connected",
  "TransactionFailure:stopped",
  "TransactionFailure:timeout",
])

/** A position in one of the build's files, 1-based. */
export type Frame = { readonly file: string; readonly line: number; readonly column: number }

export type Thrown = {
  readonly type: string
  /** The throwing one first, as in a stack. */
  readonly frames: readonly Frame[]
}

export type Fault = {
  readonly event: string
  readonly fields: Readonly<Record<string, SanitizedLogValue>>
  /** The error, then its causes. */
  readonly errors: readonly Thrown[]
}

export const isFault = (record: LogRecord): boolean => FAULTS.has(record.event)

/** The build names its files `name-hash.js`, and the log keeps only our own origin's without their address. */
const FRAME = /(?:^|[\s(@])([\w.-]+-[\w-]{8}\.js):(\d+):(\d+)\)?$/

const framesOf = (stack: SanitizedLogValue | undefined): Frame[] =>
  typeof stack !== "string"
    ? []
    : stack.split("\n").flatMap((line) => {
        const [, file, row, column] = FRAME.exec(line) ?? []
        return file ? [{ file, line: Number(row), column: Number(column) }] : []
      })

/** An error as the log wrote it. Only a real `Error` keeps its `name` there: any other object's is redacted. */
const errorsOf = (value: SanitizedLogValue | undefined): Thrown[] => {
  if (value === undefined) return []
  const { name, stack, cause, errors } = (typeof value === "object" && value !== null ? value : {}) as Record<string, SanitizedLogValue>
  if (typeof name !== "string" || name === "[redacted]") return [{ type: "not an error", frames: [] }]
  return [
    { type: /^[A-Za-z][\w:.-]{0,63}$/.test(name) ? name : "Error", frames: framesOf(stack) },
    ...(cause === undefined || cause === null ? [] : errorsOf(cause)),
    ...(Array.isArray(errors) ? errors.flatMap(errorsOf) : []),
  ]
}

/** The fault a log line tells of, or undefined when it is none or nothing to report. */
export const faultOf = (record: LogRecord): Fault | undefined => {
  const checks = FAULTS.get(record.event)
  if (!checks) return undefined
  const line = record.fields ?? {}
  // Another window has the account's files.
  if (line.busy === true) return undefined
  const errors = errorsOf(line.error)
  if (errors.some(({ type }) => NEVER_SENT.has(type))) return undefined
  if (UNCAUGHT.has(record.event) && !errors.some(({ frames }) => frames.length > 0)) return undefined
  const fields = Object.fromEntries(
    Object.entries(checks).flatMap(([name, check]) => {
      const value = line[name]
      return value !== undefined && check(value) ? [[name, value]] : []
    }),
  )
  return { event: record.event, fields, errors }
}
