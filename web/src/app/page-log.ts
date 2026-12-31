/**
 * The page's log, its errors nobody caught included. `main.tsx` imports it
 * first and the build keeps it in a file of its own (vite.config.ts), so what
 * goes wrong while the app's files run is heard too. Solid's file runs before
 * it. With a file missing, or one the browser cannot read, none of this runs
 * (boot-guard.js).
 */

import { getApiBaseUrl } from "@inline/config"
import { Log, LogRingBuffer } from "@inline/log"
import { APP_VERSION, BUILD_ID } from "../core/build"
import { FaultReporter, isTeamBrowser, releaseOf } from "../faults/report"
import { logUncaught } from "../faults/uncaught"
import { previewGate } from "./preview-gate"

/** What the diagnostics a person can copy hold. */
export const logs = new LogRingBuffer(500)

/** Only the deployed preview reports, and only from the team's browsers. */
export const faults = new FaultReporter({
  allowed: () =>
    import.meta.env.PROD &&
    !__INLINE_DEMO__ &&
    previewGate(getApiBaseUrl()) !== undefined &&
    location.hostname.endsWith(".inline.chat") &&
    isTeamBrowser(() => localStorage),
  context: () => ({ release: releaseOf(APP_VERSION, BUILD_ID), origin: location.origin, userAgent: navigator.userAgent }),
})

export const log = new Log("App", { recordSinks: [logs, faults], sink: import.meta.env.DEV ? undefined : false })

/** What the link says of itself: who leads, a core that stopped. */
export const linkLog = new Log("Link", { recordSinks: [logs, faults] })

logUncaught(window, log)
