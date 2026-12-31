/**
 * Errors nothing caught go to the app's log, and so to the diagnostics a
 * person can copy: what a boundary in the views stopped (`Contained` hands it
 * to `reportError`), what a handler or a timer threw, and promises nobody
 * waited for.
 */

import type { Log } from "@inline/log"

type Target = Pick<EventTarget, "addEventListener">

/** All the core's worker needs: an uncaught error ends it, and the page logs that. */
export const logRejections = (target: Target, log: Pick<Log, "error">): void =>
  target.addEventListener("unhandledrejection", (event) =>
    log.error("unhandled rejection", { error: (event as PromiseRejectionEvent).reason }),
  )

export const logUncaught = (target: Target, log: Pick<Log, "error">): void => {
  target.addEventListener("error", (event) => {
    const { error } = event as ErrorEvent
    // Without one it is the browser's own notice (a resize loop) or another origin's script.
    if (error != null) log.error("uncaught error", { error })
  })
  logRejections(target, log)
}
