/**
 * Message notifications, the unread badge and the window's title for a session: the part of
 * `attachNotifications` (`features/notifications`) the first frame does not
 * need. Loaded on the idle lane after the first paint (`boot.ts`). The
 * permission prompt is made at once instead (the "Turn on notifications"
 * banner is on the first frame, so it must not appear later and move the
 * panes).
 *
 * Nothing is missed by attaching a moment late: the controller's source is
 * the core's `newMessages` query, a list of the last two minutes' incoming
 * messages, not an event stream; the badge is set from the current count.
 */

import { signal, type Dispose } from "@inline/reactive"
import { AccountSettings, type AccountSession } from "@inline/view/features"
import { attachBadge, createNotificationController, type AttachNotificationsOptions } from "../features/notifications"
import { NARROW_WIDTH } from "./narrow"
import { attachWindowTitle } from "./window-title"

export type MessageNotificationsOptions = Omit<AttachNotificationsOptions, "storage" | "session"> & {
  readonly session: AccountSession
  readonly platform: { readonly window: { setTitle(title: string): void } }
}

/** A photo that was on screen lately is in the page's memory. One that is not is fetched by asking, for the next message. */
const pictureReady = (url: string): boolean => {
  const image = new Image()
  image.src = url
  return image.complete && image.naturalWidth > 0
}

export const attachMessageNotifications = (options: MessageNotificationsOptions): Dispose => {
  const { session, platform } = options
  const stopBadge = attachBadge({
    count: session.badgeCount,
    badge: platform.badge,
    ...(options.badgeEnabled ? { enabled: options.badgeEnabled } : {}),
  })
  const stopTitle = attachWindowTitle(session, platform.window)
  const account = new AccountSettings({ client: session.client })
  const width = matchMedia(`(max-width: ${NARROW_WIDTH}px)`)
  const narrow = signal(width.matches)
  const onWidth = () => narrow.set(width.matches)
  width.addEventListener("change", onWidth)
  const controller = createNotificationController({
    session,
    notifications: platform.notifications,
    lifecycle: platform.lifecycle,
    clock: options.clock,
    pictureReady,
    onePane: narrow,
    ...(options.role ? { role: options.role } : {}),
    ...(options.channel ? { channel: options.channel } : {}),
    ...(options.contextId !== undefined ? { contextId: options.contextId } : {}),
    // The account's settings (Settings > Notifications, or another device), unless the caller overrides them.
    settings: { globalMode: () => account.notificationMode.peek(), reactions: () => account.reactionNotifications.peek(), ...options.settings },
    ...(options.onSound ? { onSound: options.onSound } : {}),
  })
  return () => {
    controller.dispose()
    width.removeEventListener("change", onWidth)
    account.dispose()
    stopTitle()
    stopBadge()
    try {
      options.channel?.close?.()
    } catch {
      // Already closed.
    }
  }
}

export type NotificationsChunk = typeof import("./notifications-chunk")
