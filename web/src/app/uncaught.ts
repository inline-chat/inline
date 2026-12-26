/**
 * Errors nothing caught go to the app's log, and so to the diagnostics a
 * person can copy: what a boundary in the views stopped (`Contained` hands it
 * to `reportError`), what a handler or a timer threw, and promises nobody
 * waited for.
 */

import type { Log } from "@inline/log"

/** Where it happened, as file:line:column. The log redacts addresses, and in a minified stack little else says anything. */
const places = (error: unknown): string[] =>
  (error instanceof Error ? (error.stack?.match(/[\w.-]+\.[jt]sx?(?:\?[^\s:)]*)?:\d+:\d+/g) ?? []) : []).slice(0, 12)

export const logUncaught = (target: Pick<EventTarget, "addEventListener">, log: Pick<Log, "error">): void => {
  const record = (event: string, error: unknown) => log.error(event, { error, at: places(error) })
  target.addEventListener("error", (event) => {
    const { error } = event as ErrorEvent
    // Without one it is the browser's own notice (a resize loop) or another origin's script.
    if (error != null) record("uncaught error", error)
  })
  target.addEventListener("unhandledrejection", (event) => record("unhandled rejection", (event as PromiseRejectionEvent).reason))
}
