/**
 * Where each session status is shown. One status at a time comes from the
 * session (`sessionStatus` in `@inline/view/features`, most important
 * first); this maps it onto a surface:
 *
 * - `screen`: replaces the pane area (the data cannot be used): outdated,
 *   superseded, failed, signed out by the core, and signing out (the core
 *   reports `signingOut` while it erases: nothing in the shell may act).
 * - `banner`: a line above the sidebar's buttons: storage not kept, storage full.
 * - `header`: connecting, updating, waiting for network. The same line, or the
 *   chat header's subtitle while the sidebar is hidden (rule 15).
 * - `starting`: the shell renders as usual; the sidebar says it is starting.
 * - `none`: ready.
 */

import type { DisplayedConnection, SessionHealth, SessionStatus } from "@inline/view/features"

export type StatusScreenKind = "outdated" | "superseded" | "failed" | "signedOut" | "signingOut"
export type StatusBannerKind = "storageNotKept" | "storageFull"

export type StatusSurface =
  | { readonly kind: "screen"; readonly screen: StatusScreenKind }
  | { readonly kind: "banner"; readonly banner: StatusBannerKind }
  | { readonly kind: "header" }
  | { readonly kind: "starting" }
  | { readonly kind: "none" }

export const statusSurface = (status: SessionStatus, core?: { readonly signingOut?: true } | undefined): StatusSurface => {
  // The core refuses every intent from here on and is erasing the account: no interactive shell.
  if (core?.signingOut) return { kind: "screen", screen: "signingOut" }
  switch (status) {
    case "outdated":
    case "superseded":
    case "failed":
    case "signedOut":
      return { kind: "screen", screen: status }
    case "storageNotKept":
    case "storageFull":
      return { kind: "banner", banner: status }
    case "connecting":
    case "updating":
    case "waitingForNetwork":
      return { kind: "header" }
    case "starting":
      return { kind: "starting" }
    case "ready":
      return { kind: "none" }
  }
}


/**
 * Said on the sign-in screen when the last sign-out could not confirm the
 * erase (`AccountSession.end` resolved `eraseFailed` or `timedOut`). The boot
 * sweep and the account's next start remove what is left.
 */
export const eraseIncompleteText = {
  title: "Some data from your last session may still be on this device.",
  body: "It will be removed the next time Inline starts.",
} as const

/** Words for each storage state, and the whole story for its tooltip. */
const storageText: Record<StatusBannerKind, SidebarNotice> = {
  storageNotKept: {
    text: "Not saved on this device",
    detail: "Messages aren't being kept on this device. They will load again next time.",
  },
  storageFull: {
    text: "Storage is full",
    detail: "Storage on this device is full. New messages can't be saved until space is freed.",
  },
}

/** The composer's note while storage is full (the composer keeps any rejected text). */
export const storageFullComposerNote = "Storage is full: messages can't be sent until space is freed."

/** Words for the connection states (rule 15). */
export const connectionText = {
  connecting: "Connecting…",
  updating: "Updating…",
  waitingForNetwork: "Waiting for network…",
} as const

export type SidebarNotice = { readonly text: string; readonly detail?: string; readonly retry?: true }

/** The line above the sidebar's buttons, if there is anything to say. */
export const sidebarNotice = (
  surface: StatusSurface,
  connection: DisplayedConnection | undefined,
  health: SessionHealth,
): SidebarNotice | undefined => {
  const storage = surface.kind === "banner" ? surface.banner : undefined
  if (storage === "storageFull") return storageText.storageFull
  if (connection) return { text: connectionText[connection] }
  // Only what a retry may help: the rest needs a newer build, and the user can do nothing about it.
  if (health.kind === "syncStalled" && health.retryable) return { text: "Some chats aren't up to date", retry: true }
  // True for as long as the window is open: it gives way to anything that changes.
  return storage && storageText[storage]
}
