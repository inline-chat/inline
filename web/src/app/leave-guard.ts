/**
 * The browser asks before the last tab goes while a file that was sent is
 * still uploading (`CoreResource.closingStopsUploads`). It has its own words
 * for that, and asks only somebody who has used the page. The listener is
 * there only as long as there is something to ask about: with one, a browser
 * does not keep the page for going back to it.
 */

import { effect, type ReadSignal } from "@inline/reactive"

export type LeaveGuard = {
  /** The app itself reloads or leaves the page now: nobody is asked. */
  readonly leaving: () => void
  readonly dispose: () => void
}

const ask = (event: BeforeUnloadEvent): void => {
  event.preventDefault()
  // Older browsers ask for a value.
  event.returnValue = true
}

export const bindLeaveGuard = (window: Window, wanted: ReadSignal<boolean>): LeaveGuard => {
  const off = () => window.removeEventListener("beforeunload", ask)
  const stop = effect(() => {
    if (!wanted.get()) return
    window.addEventListener("beforeunload", ask)
    return off
  })
  return { leaving: off, dispose: stop }
}
