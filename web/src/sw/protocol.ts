/**
 * What the build, the service worker and the page agree on: the injected
 * configuration, cache names and the messages between page and worker.
 *
 * Imported by the worker, the page-side registration and the build plugin, so
 * it must stay free of any import (the worker bundle is checked for that).
 */

/** One file the worker precaches. */
export interface PrecacheEntry {
  /** Absolute path on the app origin, e.g. `/assets/index-BP8BdOia.js`. */
  readonly url: string
  /** First 16 hex characters of the SHA-256 of the file's bytes. Install checks it. */
  readonly revision: string
  /** Size in bytes, for the lab and the build report. */
  readonly size: number
}

/** Injected into the worker at build time as `__INLINE_SW_CONFIG__`. */
export interface ServiceWorkerConfig {
  /**
   * The app build this worker belongs to: the same value as the page's
   * `__INLINE_BUILD_ID__`. Build IDs sort lexically, newest last.
   */
  readonly buildId: string
  /**
   * The shell document, fetched at this URL and served for every app
   * navigation. `url` is the site root (`/`), not `/index.html`, because static
   * hosts commonly redirect `/index.html` to `/`.
   */
  readonly shell: PrecacheEntry
  /** Hashed JS, CSS, worker chunks and the SQLite WASM. */
  readonly assets: readonly PrecacheEntry[]
  /**
   * Requests under this path that are not in `assets` may belong to an older
   * build an old tab still runs; they are looked up in the caches of other
   * builds before going to the network. Everything under it is content-hashed.
   */
  readonly assetsPath: string
  /**
   * The content policy of the shell's meta tag, read at build time. The worker
   * adds it as a response header to the shell it serves (an identical policy
   * in a header and a meta tag enforce the same thing; the header also covers
   * what comes before the meta tag). Absent when the shell has none.
   */
  readonly shellPolicy?: string
  /** Navigations to these path prefixes are never answered with the shell. */
  readonly navigationDenylist: readonly string[]
  /**
   * Replace every installed worker with one that deletes the caches and
   * unregisters.
   */
  readonly killSwitch: boolean
}

/** Every cache this module owns starts with this, and nothing else does. */
export const CACHE_PREFIX = "inline-sw-"
/** One cache per build, holding exactly the build's precache manifest. */
export const SHELL_CACHE_PREFIX = `${CACHE_PREFIX}shell-`
/** Bookkeeping: which build each open window runs, and whom pushes are for (user ID, and IDs of the last messages). */
export const META_CACHE = `${CACHE_PREFIX}meta`

export const shellCacheName = (buildId: string): string => `${SHELL_CACHE_PREFIX}${buildId}`

export const buildIdOfCache = (name: string): string | null =>
  name.startsWith(SHELL_CACHE_PREFIX) ? name.slice(SHELL_CACHE_PREFIX.length) : null

/** Synthetic keys, never requested by the app and never served. */
export const COMPLETE_MARKER_PATH = "/__inline-sw/complete"
export const CLIENT_BUILDS_PATH = "/__inline-sw/client-builds"
export const PUSH_USER_PATH = "/__inline-sw/push-user"
export const PUSHED_PATH = "/__inline-sw/pushed"

// ---------------------------------------------------------------------------
// Messages

/** Page to worker. */
export type PageMessage =
  /** The user chose to update: the waiting worker takes over. */
  | { readonly type: "inline-sw:skip-waiting" }
  /** This window runs `buildId`; its files must stay cached while it lives. */
  | { readonly type: "inline-sw:hello"; readonly buildId: string }
  /** Which build are you? Answered with `inline-sw:build` to the asking window. */
  | { readonly type: "inline-sw:which-build" }
  /** Whether this window took the click it was asked to (`inline-sw:notification-click`). */
  | { readonly type: "inline-sw:click-answer"; readonly ask: string; readonly taken: boolean }
  /** Whom pushes are for from now on; nobody without a `user`. Answered with `inline-sw:push-user-kept` once it is written down. */
  | { readonly type: "inline-sw:push-user"; readonly ask: string; readonly user?: PushUser }

/** Whose messages this browser shows when no page is there to show them. */
export interface PushUser {
  readonly userId: string
  /** Whether a notification may make a sound. */
  readonly sounds: boolean
}

/** What a push told of. */
export interface Pushed {
  readonly chatId: string
  /** Absent for a reaction. */
  readonly messageId?: string
  /** Milliseconds since the epoch. */
  readonly at: number
}

/** Worker to page. */
export type WorkerMessage = { readonly type: "inline-sw:build"; readonly buildId: string }

/** Worker to page: the answer to `inline-sw:push-user`. A worker without push does not answer. */
export type PushUserKept = { readonly type: "inline-sw:push-user-kept"; readonly ask: string }

/** Worker to page, about notifications. A window of an older build ignores them, so a click then goes to another one. */
export type NotificationMessage =
  /** Take this click, unless it is `until` (milliseconds since the epoch) already. Answered with `inline-sw:click-answer`. */
  | {
      readonly type: "inline-sw:notification-click"
      readonly ask: string
      readonly until: number
      readonly tag: string
      readonly data: ShownNotification["click"]["data"]
      readonly press?: NotificationPress
    }
  /** The user clicked or dismissed it. */
  | { readonly type: "inline-sw:notification-gone"; readonly id: string }

export interface NotificationPress {
  readonly id: string
  readonly label: string
  readonly title: string
  readonly reply?: string
}

/** What a notification carries (`Notification.data`): all the worker needs for a click on it. */
export interface ShownNotification {
  /** One per notification shown. */
  readonly id: string
  /**
   * The page that shows it, which holds `notificationOwnerLock(owner)`. Empty: nobody's, it stays until the user has
   * seen it. `PUSH_OWNER`: the worker showed it, and the next page to look closes it.
   */
  readonly owner: string
  /** Where a click goes when no window takes it: a path of the app. */
  readonly url: string
  readonly actions: readonly { readonly id: string; readonly label: string; readonly reply?: string }[]
  readonly click: {
    readonly tag: string
    readonly title: string
    readonly data: { readonly [key: string]: string | number | boolean | null }
  }
}

/** No page has this name, so nobody holds its lock. */
export const PUSH_OWNER = "push"

/** Held by a page as long as it lives, so that the next one knows whose notifications were left behind. */
export const notificationOwnerLock = (owner: string): string => `inline-notifications/${owner}`

/** Only this app shows notifications here, so the shape of one of ours is all there is to check. */
export const isShownNotification = (data: unknown): data is ShownNotification => {
  const { id, owner, url, actions, click } = (data ?? {}) as Partial<ShownNotification>
  return typeof id === "string" && typeof owner === "string" && typeof url === "string" && Array.isArray(actions) && typeof click?.tag === "string"
}

export const isNotificationMessage = (data: unknown): data is NotificationMessage => {
  const type = (data as { type?: unknown } | null)?.type
  return type === "inline-sw:notification-click" || type === "inline-sw:notification-gone"
}

export const isPushUserKept = (data: unknown): data is PushUserKept => (data as { type?: unknown } | null)?.type === "inline-sw:push-user-kept"

export const isPageMessage = (data: unknown): data is PageMessage => {
  if (typeof data !== "object" || data === null) return false
  const type = (data as { type?: unknown }).type
  if (type === "inline-sw:skip-waiting" || type === "inline-sw:which-build" || type === "inline-sw:click-answer" || type === "inline-sw:push-user") return true
  return type === "inline-sw:hello" && typeof (data as { buildId?: unknown }).buildId === "string"
}

export const isWorkerMessage = (data: unknown): data is WorkerMessage =>
  typeof data === "object" &&
  data !== null &&
  (data as { type?: unknown }).type === "inline-sw:build" &&
  typeof (data as { buildId?: unknown }).buildId === "string"

/** Lowercase hex of the first 8 bytes: the revision format of `PrecacheEntry`. */
export const revisionOf = (digest: ArrayBuffer): string =>
  Array.from(new Uint8Array(digest).subarray(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("")
