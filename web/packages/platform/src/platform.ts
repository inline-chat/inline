/**
 * What the app asks of the browser. A capability a browser can lack is
 * available or explicitly unavailable (`Capability<T>`), so a caller can hide
 * the feature instead of failing. `createWebPlatform` (src/web) implements
 * it, and `createFakePlatform` (src/testing) for other packages' tests.
 */

import type { Dispose, ReadSignal } from "@inline/reactive"
import type { Capability } from "./capability"

// ---------------------------------------------------------------------------
// info

export type OperatingSystem = "mac" | "windows" | "linux" | "chromeos" | "ios" | "android" | "unknown"

export interface PlatformInfo {
  readonly os: OperatingSystem
  /** The primary shortcut modifier: Cmd on Apple systems, Ctrl elsewhere. */
  readonly shortcutModifier: "meta" | "ctrl"
}

// ---------------------------------------------------------------------------
// notifications

export type NotificationPermissionState = "default" | "granted" | "denied"

/**
 * Plain, structured-cloneable data that identifies where a click goes: for
 * a message, `{ chatId, messageId }` as strings. It may
 * later cross a service worker, so no functions or objects.
 */
export type NotificationData = { readonly [key: string]: string | number | boolean | null }

export interface NotificationAction {
  readonly id: string
  readonly label: string
  /** It takes typed text, where the browser has a field for it; this is what the empty field says. */
  readonly reply?: string
}

export interface NotificationRequest {
  /**
   * Stable identity, one per message (`messageNotificationTag`). Showing a
   * tag again replaces the earlier notification instead of adding one, and an
   * implementation ignores a tag it already showed in this context.
   */
  readonly tag: string
  readonly title: string
  readonly body?: string
  /** Conversation key (`chatNotificationGroup`) for OS grouping where supported. */
  readonly group?: string
  /** Image URL (an avatar). Must be same-origin or from the media origin. */
  readonly icon?: string
  /** No sound or vibration. */
  readonly silent?: boolean
  /** An urgent nudge: stays until dismissed where the system allows it. */
  readonly urgent?: boolean
  /** Buttons, the most useful first: as many as the browser shows, which can be none. */
  readonly actions?: readonly NotificationAction[]
  /** The address a click opens when no page is left to take it. */
  readonly url?: string
  readonly data: NotificationData
}

export interface NotificationClick {
  readonly tag: string
  readonly data: NotificationData
  /** The button pressed. Absent for a click on the notification itself. */
  readonly press?: NotificationPress
}

export interface NotificationPress {
  readonly id: string
  readonly label: string
  /** The title of the notification it was on. */
  readonly title: string
  /** What was typed. Absent for a Reply pressed where the browser has no field: the window is focused then. */
  readonly reply?: string
}

export interface Notifications {
  readonly permission: ReadSignal<NotificationPermissionState>
  /**
   * Ask for permission, from a click or key handler: browsers ignore or
   * penalize prompts without one. Resolves to the resulting state.
   */
  requestPermission(): Promise<NotificationPermissionState>
  /** How many buttons a notification shown now can have; often none. */
  buttons(): number
  /** Shows it if permission is granted. Returns whether it was shown. */
  show(request: NotificationRequest): boolean
  /** It is read or answered: a group closes with its newest message. */
  close(tag: string): void
  /** Its message is gone. Others of its group stay, shown again without a sound. */
  withdraw(tag: string): void
  /** Close every open notification whose data matches, e.g. one chat's on read. */
  closeWhere(match: (data: NotificationData) => boolean): void
  /**
   * A click on the notification, which also focuses the window, or on one of
   * its buttons. A click on one that another tab showed can come here too.
   * Return whether you took it: if not, another tab is asked.
   */
  onClick(listener: (click: NotificationClick) => boolean): Dispose
}

// ---------------------------------------------------------------------------
// badge

export interface BadgeSetOptions {
  /** Skip the increase debounce: sign-in, sign-out, re-enabling the badge. */
  readonly immediate?: boolean
}

export interface Badge {
  /**
   * The count of prominent unread chats. Decreases show
   * at once, increases after 500 ms (`createBadgeController`).
   */
  set(count: number, options?: BadgeSetOptions): void
  /** The count on display now. */
  readonly count: ReadSignal<number>
}

// ---------------------------------------------------------------------------
// links

export interface Links {
  /**
   * Open a URL outside the app: a new browser context with
   * `noopener,noreferrer`. Every URL passes the injected safety check first. Returns false when it was refused.
   */
  openExternal(url: string): boolean
}

// ---------------------------------------------------------------------------
// storage

export interface StorageEstimate {
  readonly usage: number
  readonly quota: number
}

export interface PersistentStorage {
  /** Whether the origin's storage is exempt from eviction. Null until known or where unsupported. */
  readonly persisted: ReadSignal<boolean | null>
  readonly estimate: ReadSignal<StorageEstimate | null>
  /**
   * Whether `requestPersistence` can ask without showing a prompt. False in
   * Firefox, which prompts.
   */
  readonly canRequestSilently: boolean
  /** Asking would show a prompt: not persisted, and not refused since the page loaded. For a button. */
  readonly canPrompt: ReadSignal<boolean>
  /**
   * Ask for persistence where the browser decides without a prompt; elsewhere
   * report the current state without asking, unless `prompt` says a person
   * wants to be asked. Resolves to the persisted state.
   */
  requestPersistence(options?: { readonly prompt?: boolean }): Promise<boolean>
  refreshEstimate(): Promise<void>
}

// ---------------------------------------------------------------------------
// lifecycle

export interface PageHideEvent {
  /** True when the page goes into the back-forward cache and may come back. */
  readonly persisted: boolean
}

export interface Lifecycle {
  readonly visible: ReadSignal<boolean>
  readonly focused: ReadSignal<boolean>
  readonly online: ReadSignal<boolean>
  onPageHide(listener: (event: PageHideEvent) => void): Dispose
}

// ---------------------------------------------------------------------------
// window

export interface WindowChrome {
  /** The base title. The badge adds its own prefix. */
  setTitle(title: string): void
  readonly title: ReadSignal<string>
}

// ---------------------------------------------------------------------------
// updater

export type UpdateState =
  | { readonly status: "none" }
  | { readonly status: "available"; readonly version?: string }
  | { readonly status: "ready"; readonly version?: string }

export interface Updater {
  readonly state: ReadSignal<UpdateState>
  /** Restart into the ready version. Does nothing unless the state is `ready`. */
  apply(): void
}

// ---------------------------------------------------------------------------

export interface Platform {
  readonly info: PlatformInfo
  readonly notifications: Capability<Notifications>
  readonly badge: Badge
  readonly links: Links
  readonly storage: Capability<PersistentStorage>
  readonly lifecycle: Lifecycle
  readonly window: WindowChrome
  readonly updater: Updater
}
