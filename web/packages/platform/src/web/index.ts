/**
 * The web implementation of `Platform`, over an injected `window`,
 * `document` and `navigator` (`WebEnv`). Defaults to the real globals, read
 * when `createWebPlatform` is called, never at import.
 */

import type { Platform } from "../platform"
import { createUpdateFeed, type UpdateFeed } from "../update-feed"
import { createWebTitleAndBadge } from "./badge"
import { webEnvFromGlobals, type WebEnv, type WorkerNotifier } from "./env"
import { webPlatformInfo } from "./info"
import { createWebLifecycle } from "./lifecycle"
import { createWebLinks, type ExternalUrlCheck } from "./links"
import { createWebNotifications } from "./notifications"
import { createWebStorage } from "./storage"

export type { WorkerNotificationOptions, WorkerNotifier } from "./env"

export interface WebPlatformOptions {
  /** Required: the link-scheme allowlist from `chat-ui`. */
  readonly isSafeExternalUrl: ExternalUrlCheck
  /** Shows notifications through the service worker, where there is one. */
  readonly workerNotifier?: WorkerNotifier
  /** Defaults to `webEnvFromGlobals()`. */
  readonly env?: WebEnv
}

export interface WebPlatform extends Platform {
  /** Where the service worker glue reports update state and installs `apply`. */
  readonly updates: UpdateFeed
  /** Remove listeners and timers. The page title and favicon are restored. */
  dispose(): void
}

export const createWebPlatform = (options: WebPlatformOptions): WebPlatform => {
  const env = options.env ?? webEnvFromGlobals()
  const titleAndBadge = createWebTitleAndBadge(env)
  const notifications = createWebNotifications(env, options.workerNotifier)
  const lifecycle = createWebLifecycle(env)
  const { updater, feed } = createUpdateFeed()

  return {
    info: webPlatformInfo(env.navigator),
    notifications: notifications.capability,
    badge: titleAndBadge.badge,
    links: createWebLinks(env, options.isSafeExternalUrl),
    storage: createWebStorage(env),
    lifecycle: lifecycle.lifecycle,
    window: { setTitle: titleAndBadge.setTitle, title: titleAndBadge.title },
    updater,
    updates: feed,
    dispose() {
      titleAndBadge.dispose()
      notifications.dispose()
      lifecycle.dispose()
    },
  }
}
