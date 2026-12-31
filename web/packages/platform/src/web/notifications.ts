/**
 * Notifications through the service worker (`WorkerNotifier`): with buttons,
 * and the only ones Chrome on Android shows. Until a worker is ready, and
 * without one (development), page notifications (`new Notification`), which
 * have no buttons.
 *
 * Identity: one tag per message; a tag already shown in this context is
 * ignored, so a replayed update cannot notify twice. Web notifications have
 * no groups, so a group (a conversation) has one notification, which shows
 * its newest message and how many it stands for; messages that follow each
 * other closely change it without a sound. Cross-tab de-duplication is the
 * caller's job (only the leader shows notifications, package 2H).
 */

import { signal } from "@inline/reactive"
import { available, unavailable, type Capability } from "../capability"
import type {
  NotificationClick,
  NotificationData,
  NotificationPermissionState,
  NotificationRequest,
  Notifications,
} from "../platform"
import { toPermissionState, type PageNotificationLike, type PageNotificationOptions, type PermissionStatusLike, type WebEnv, type WorkerNotifier } from "./env"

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
  readonly byWorker: boolean
}

export interface WebNotifications {
  readonly capability: Capability<Notifications>
  dispose(): void
}

export const createWebNotifications = (env: WebEnv, worker?: WorkerNotifier): WebNotifications => {
  const api = env.Notification
  if (!api) {
    return { capability: unavailable("no-notification-api"), dispose: () => {} }
  }
  // Chrome on Android, and what is built on it, has the constructor and refuses every call: only a service worker shows
  // one there. Without ours nothing should ask for a permission that brings no notification. Firefox shows them.
  if (!worker && /\bAndroid\b(?!.*\bFirefox\/)/.test(env.navigator.userAgent)) {
    return { capability: unavailable("page-notifications-refused"), dispose: () => {} }
  }

  const permission = signal<NotificationPermissionState>(toPermissionState(api.permission))
  /** By the tag the browser knows it by: the group's, or the message's own. */
  const open = new Map<string, Shown>()
  /** When each group last showed a message. */
  const lastShown = new Map<string, number>()
  const shownTags = new Set<string>()
  const clickListeners = new Set<(click: NotificationClick) => boolean>()
  let disposed = false

  // Follow changes the user makes in browser settings and in other tabs: told by the browser where it does, and read
  // again when the person comes back to this tab or another tab stores something (its notifications switch, once allowed).
  let status: PermissionStatusLike | null = null
  const readPermission = () => {
    // The Permissions API says "prompt" where Notification says "default".
    permission.set(toPermissionState(api.permission))
  }
  try {
    void env.navigator.permissions
      ?.query({ name: "notifications" })
      .then((result) => {
        if (disposed) return
        status = result
        result.addEventListener("change", readPermission)
      })
      .catch(() => {})
  } catch {
    // Permissions API missing or the name unsupported.
  }
  env.window.addEventListener("focus", readPermission)
  env.window.addEventListener("storage", readPermission)
  env.document.addEventListener("visibilitychange", readPermission)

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
    const { data, tag } = request
    const title = requests.length > 1 ? `${request.title} · ${requests.length} new` : request.title
    const options: PageNotificationOptions = {
      tag: key,
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.icon !== undefined ? { icon: request.icon } : {}),
      ...(request.silent || silent ? { silent: true } : {}),
      ...(request.urgent ? { requireInteraction: true } : {}),
    }
    const hold = (notification: PageNotificationLike, byWorker: boolean) => {
      // The browser replaces by tag only what was shown the same way.
      const before = open.get(key)
      if (before && before.byWorker !== byWorker) remove(key)
      open.set(key, { notification, data, requests, byWorker })
      notification.onclose = () => {
        if (open.get(key)?.notification === notification) open.delete(key)
      }
    }
    const showInPage = (): boolean => {
      let notification: PageNotificationLike
      try {
        notification = new api(title, options)
      } catch {
        // Chrome on Android throws.
        return false
      }
      hold(notification, false)
      notification.onclick = () => {
        try {
          env.window.focus()
        } catch {
          // Focus is best effort.
        }
        remove(key)
        clicked({ tag, data })
      }
      return true
    }
    if (!worker?.ready()) return showInPage()
    const notification = worker.show(
      title,
      {
        ...options,
        tag: key,
        actions: (request.actions ?? []).slice(0, notifications.buttons()),
        url: request.url ?? "/",
        click: { tag, title: request.title, data },
      },
      () => {
        if (open.get(key)?.notification === notification && !showInPage()) open.delete(key)
      },
    )
    hold(notification, true)
    return true
  }

  /** Whether somebody took it. */
  const clicked = (click: NotificationClick): boolean => Array.from(clickListeners, (listener) => listener(click)).includes(true)
  worker?.onClick(clicked)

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
    async requestPermission() {
      const current = toPermissionState(api.permission)
      if (current !== "default") {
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
    buttons: () => (worker?.ready() ? (api.maxActions ?? 0) : 0),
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
  }

  return {
    capability: available(notifications),
    dispose() {
      disposed = true
      status?.removeEventListener("change", readPermission)
      env.window.removeEventListener("focus", readPermission)
      env.window.removeEventListener("storage", readPermission)
      env.document.removeEventListener("visibilitychange", readPermission)
      clickListeners.clear()
    },
  }
}
