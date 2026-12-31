/**
 * Sends faults (`fault.ts`) to Sentry, for the team. Our own few lines rather
 * than Sentry's package: that one copies messages, addresses and clicks unless
 * told not to, this one can only send what `Fault` holds.
 */

import type { LogRecord, LogRecordSink } from "@inline/log"
import { faultOf, type Fault, type Thrown } from "./fault"

/** The project's public key: it can only add events. The content policy allows this address (`tooling/hosting-headers.ts`). */
export const REPORT_URL =
  "https://o124360.ingest.us.sentry.io/api/4512696662622208/envelope/?sentry_version=7&sentry_key=9864d5b8b1fbe1ae524b1d9cc041d5ca"

/** Set once an account of the team has signed in here. It outlives the sign-out: a page that breaks before it knows who is signed in reports too. */
const TEAM_KEY = "inline.reports"

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">

export const rememberTeam = (storage: Storage | undefined): void => {
  try {
    storage?.setItem(TEAM_KEY, "1")
  } catch {
    // Storage is blocked or full: this browser reports nothing.
  }
}

export const isTeamBrowser = (storage: () => Storage): boolean => {
  try {
    return storage().getItem(TEAM_KEY) === "1"
  } catch {
    return false
  }
}

/** `2026-12-31T10:15:00.123Z` as `20261231T101500123Z`: a release may not hold every character. */
export const releaseOf = (version: string, buildId: string): string => `inline-web@${version}+${buildId.replace(/[^0-9A-Za-z]/g, "")}`

export type ReportContext = {
  readonly release: string
  /** Where the build's files are served, and its source maps with them. */
  readonly origin: string
  readonly userAgent: string
}

/** Who logged it: the page, or the core in its worker. */
export type FaultPlace = "page" | "core"

/** Sentry's envelope with one event: three lines of JSON. */
export const envelopeOf = (fault: Fault, place: FaultPlace, context: ReportContext, id: string, at: Date): string => {
  const exception = ({ type, frames }: Thrown, index: number) => ({
    type,
    value: index === 0 ? fault.event : "cause",
    ...(frames.length > 0
      ? {
          stacktrace: {
            // Sentry wants the oldest call first.
            frames: frames.toReversed().map(({ file, line, column }) => ({
              filename: `${context.origin}/assets/${file}`,
              abs_path: `${context.origin}/assets/${file}`,
              lineno: line,
              colno: column,
              in_app: true,
            })),
          },
        }
      : {}),
  })
  const uncaught = fault.event === "uncaught error" || fault.event === "unhandled rejection"
  const event = {
    event_id: id,
    timestamp: at.toISOString(),
    platform: "javascript",
    level: "error",
    release: context.release,
    environment: "alpha",
    // Sentry reads the browser and the system from it.
    request: { headers: { "User-Agent": context.userAgent } },
    tags: { place, ...fault.fields },
    // Without it Sentry adds the city it guesses from the connection, also where it stores no IP address.
    user: { geo: {} },
    // The innermost cause first. A line without an error is an error of its own name.
    exception: { values: (fault.errors.length > 0 ? fault.errors : [{ type: "Error", frames: [] }]).map(exception).toReversed() },
    // Faults with a name are one issue wherever they were noticed; the others go by their stack.
    ...(uncaught ? {} : { fingerprint: [fault.event, fault.errors[0]?.type ?? "Error", ...Object.values(fault.fields).map(String)] }),
    sdk: { name: "inline.javascript.web", version: "1.0.0", settings: { infer_ip: "never" } },
  }
  return [{ event_id: id, sent_at: at.toISOString() }, { type: "event" }, event].map((line) => JSON.stringify(line)).join("\n")
}

/** As text, so the browser asks no permission first. Refused by a blocker or offline: it is not tried again. */
export const sendReport = (body: string): void => {
  fetch(REPORT_URL, { method: "POST", body, credentials: "omit", referrerPolicy: "no-referrer", keepalive: true }).catch(() => {})
}

export type FaultReporterOptions = {
  /** Asked for every fault: the first sign-in comes after the page's start. */
  readonly allowed: () => boolean
  readonly context: () => ReportContext
  readonly send?: (body: string) => void
}

/** A sink of the page's log, and of what the core hands over. Each fault goes out once in a page's life. */
export class FaultReporter implements LogRecordSink {
  readonly #options: FaultReporterOptions
  readonly #reported = new Set<string>()

  constructor(options: FaultReporterOptions) {
    this.#options = options
  }

  readonly write = (record: LogRecord, place: FaultPlace = "page"): void => {
    const fault = faultOf(record)
    if (!fault || !this.#options.allowed()) return
    const [error] = fault.errors
    const key = JSON.stringify([fault.event, error?.type, error?.frames[0], fault.fields])
    if (this.#reported.has(key)) return
    // Before it is sent: one thrown on every frame must not become a request on every frame.
    this.#reported.add(key)
    const id = crypto.randomUUID().replaceAll("-", "")
    ;(this.#options.send ?? sendReport)(envelopeOf(fault, place, this.#options.context(), id, new Date()))
  }
}
