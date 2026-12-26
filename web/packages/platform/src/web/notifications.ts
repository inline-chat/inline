/**
 * Page notifications (`new Notification`). No action buttons or inline reply:
 * those need a service worker registration's `showNotification`, which only
 * some browsers honor; the flags say so and `onAction` never fires.
 *
 * Identity: one tag per message; a tag already shown in this context is
 * ignored, so a replayed update cannot notify twice. Page notifications have
 * no groups, so a group (a conversation) has one notification, which shows
 * its newest message and how many it stands for; messages that follow each
 * other closely change it without a sound. Cross-tab de-duplication is the
 * caller's job (only the leader shows notifications, package 2H).
 */

import type { Dispose } from "@inline/reactive"
import { signal } from "@inline/reactive"
import { available, unavailable, type Capability } from "../capability"
import { isUserGesture } from "../gesture"
import type {
  NotificationActionEvent,
  NotificationClick,
  NotificationData,
  NotificationPermissionState,
  NotificationRequest,
  Notifications,
} from "../platform"
import { toPermissionState, type PageNotificationLike, type PermissionStatusLike, type WebEnv } from "./env"

/** How many tags a context remembers for de-duplication. */
export const SHOWN_TAG_MEMORY = 500

/** A message this soon after the last one of its group makes no sound of its own. */
export const BURST_MS = 10_000

/** What is on screen for one group, or for one message that has none. */
type Shown = {
  readonly notification: PageNotificationLike
  readonly data: NotificationData
  /** The messages it stands for, the shown one last. */
  readonly requests: readonly NotificationRequest[]
}

export interface WebNotifications {
  readonly capability: Capability<Notifications>
  dispose(): void
}

export const createWebNotifications = (env: WebEnv): WebNotifications => {
  const api = env.Notification
  if (!api) {
    return { capability: unavailable("no-notification-api"), dispose: () => {} }
  }

  const permission = signal<NotificationPermissionState>(toPermissionState(api.permission))
  /** By the tag the browser knows it by: the group's, or the message's own. */
  const open = new Map<string, Shown>()
  /** When each group last showed a message. */
  const lastShown = new Map<string, number>()
  const shownTags = new Set<string>()
  const clickListeners = new Set<(click: NotificationClick) => void>()
  let disposed = false

  // Follow changes the user makes in browser settings, where supported.
  let status: PermissionStatusLike | null = null
  const onStatusChange = () => {
    // The Permissions API says "prompt" where Notification says "default".
    permission.set(toPermissionState(api.permission))
  }
  try {
    void env.navigator.permissions
      ?.query({ name: "notifications" })
      .then((result) => {
        if (disposed) return
        status = result
        result.addEventListener("change", onStatusChange)
      })
      .catch(() => {})
  } catch {
    // Permissions API missing or the name unsupported.
  }

  const remember = (tag: string) => {
    shownTags.add(tag)
    if (shownTags.size <= SHOWN_TAG_MEMORY) return
    const oldest = shownTags.values().next()
    if (!oldest.done) shownTags.delete(oldest.value)
  }

  const remove = (key: string) => {
    const entry = open.get(key)
    if (!entry) return
    open.delete(key)
    try {
      entry.notification.close()
    } catch {
      // Already gone.
    }
  }

  /** Put the newest of `requests` on screen under `key`, in place of what the browser shows with that tag. */
  const put = (key: string, requests: readonly NotificationRequest[], silent: boolean): boolean => {
    const request = requests.at(-1)!
    let notification: PageNotificationLike
    try {
      notification = new api(requests.length > 1 ? `${request.title} · ${requests.length} new` : request.title, {
        tag: key,
        ...(request.body !== undefined ? { body: request.body } : {}),
        ...(request.icon !== undefined ? { icon: request.icon } : {}),
        ...(request.silent || silent ? { silent: true } : {}),
        ...(request.urgent ? { requireInteraction: true } : {}),
      })
    } catch {
      // Chrome on Android throws: page notifications need a service worker there.
      return false
    }
    const data = request.data
    open.set(key, { notification, data, requests })
    notification.onclick = () => {
      try {
        env.window.focus()
      } catch {
        // Focus is best effort.
      }
      remove(key)
      for (const listener of Array.from(clickListeners)) listener({ tag: request.tag, data })
    }
    notification.onclose = () => {
      if (open.get(key)?.notification === notification) open.delete(key)
    }
    return true
  }

  const closeOne = (tag: string, othersStay: boolean) => {
    for (const [key, entry] of open) {
      if (!entry.requests.some((request) => request.tag === tag)) continue
      const rest = entry.requests.filter((request) => request.tag !== tag)
      // An earlier message of the group: a newer one is what is on screen.
      if (entry.requests.at(-1)!.tag !== tag) open.set(key, { ...entry, requests: rest })
      else if (!othersStay || rest.length === 0 || !put(key, rest, true)) remove(key)
      return
    }
  }

  const notifications: Notifications = {
    permission,
    async requestPermission(gesture) {
      const current = toPermissionState(api.permission)
      if (!isUserGesture(gesture) || current !== "default") {
        permission.set(current)
        return current
      }
      try {
        const result = toPermissionState(await api.requestPermission())
        permission.set(result)
        return result
      } catch {
        const result = toPermissionState(api.permission)
        permission.set(result)
        return result
      }
    },
    show(request) {
      if (disposed) return false
      if (toPermissionState(api.permission) !== "granted") return false
      if (shownTags.has(request.tag)) return false
      const key = request.group ?? request.tag
      const now = env.clock.now()
      const last = lastShown.get(key)
      const burst = last !== undefined && now - last < BURST_MS && !request.urgent
      // Within a burst the browser changes the notification with the same tag in place. Later, a new one is announced.
      const requests = [...(open.get(key)?.requests ?? []), request]
      if (!burst) remove(key)
      if (!put(key, requests, burst)) return false
      remember(request.tag)
      if (request.group !== undefined) lastShown.set(key, now)
      return true
    },
    close: (tag) => closeOne(tag, false),
    withdraw: (tag) => closeOne(tag, true),
    closeWhere(match) {
      for (const [key, entry] of Array.from(open)) if (match(entry.data)) remove(key)
    },
    onClick(listener) {
      clickListeners.add(listener)
      return () => clickListeners.delete(listener)
    },
    onAction(_listener: (event: NotificationActionEvent) => void): Dispose {
      return () => {}
    },
    supportsActions: false,
    supportsInlineReply: false,
  }

  return {
    capability: available(notifications),
    dispose() {
      disposed = true
      status?.removeEventListener("change", onStatusChange)
      clickListeners.clear()
    },
  }
}
