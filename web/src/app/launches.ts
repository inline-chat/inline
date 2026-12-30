/**
 * Links and shortcuts opened from outside the installed app. The manifest's
 * `launch_handler` keeps them in the window that is open: the browser brings
 * it to the front and hands the address over here, and the app goes there
 * without loading again. Only Chromium has this; elsewhere nothing happens.
 */

import { parseLink, type Destination } from "@inline/view"

/** `window.launchQueue`. What came before the consumer is handed over while it is being set. */
export type LaunchQueueLike = {
  setConsumer(consumer: (launch: { readonly targetURL?: string | null }) => void): void
}

export type LaunchesOptions = {
  readonly queue: LaunchQueueLike | undefined
  /** The address this page was loaded at, before anything changed it. */
  readonly openedAt: string
  /** This load is a reload: the browser may hand over the last launch again. */
  readonly reloaded: boolean
  /** This window's own storage, which a reload keeps. */
  readonly storage: Pick<Storage, "getItem" | "setItem"> | undefined
  readonly open: (destination: Destination) => void
}

const LAST_KEY = "inline.launch.last"

export const bindLaunches = ({ queue, openedAt, reloaded, storage, open }: LaunchesOptions): void => {
  if (!queue) return
  const last = (() => {
    try {
      return reloaded ? storage?.getItem(LAST_KEY) : undefined
    } catch {
      return undefined
    }
  })()
  const origin = new URL(openedAt).origin
  let starting = true
  queue.setConsumer(({ targetURL }) => {
    if (!targetURL) return
    try {
      storage?.setItem(LAST_KEY, targetURL)
    } catch {
      // Not kept: at worst a reload goes to the last link again.
    }
    // The launch this page was loaded for: the address bar already has it.
    if (starting && (targetURL === openedAt || targetURL === last)) return
    const destination = parseLink(targetURL, { appOrigins: [origin] })
    // The app's own icon, or an address that names nothing: the window is in front, and stays where it is.
    if (destination && destination.kind !== "empty") open(destination)
  })
  starting = false
}
