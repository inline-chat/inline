/**
 * A `Platform` for other packages' tests. It records what the app asked for
 * (notifications, badge values, opened links) and lets a test drive what the
 * app observes (permission, visibility, focus, online state, time). The badge
 * rule is the real one, on a manual clock.
 */

import { batch, computed, signal, type Dispose } from "@inline/reactive"
import { available, unavailable } from "../capability"
import { createBadgeController } from "../badge-policy"
import type {
  NotificationClick,
  NotificationPermissionState,
  NotificationRequest,
  Notifications,
  OperatingSystem,
  PageHideEvent,
  PersistentStorage,
  Platform,
  StorageEstimate,
} from "../platform"
import { createUpdateFeed, type UpdateFeed } from "../update-feed"
import { manualClock, type ManualClock } from "./manual-clock"

export interface FakePlatformOptions {
  readonly os?: OperatingSystem
  readonly clock?: ManualClock
  /** Set to false for a context without notifications. */
  readonly notificationsAvailable?: boolean
  readonly notificationPermission?: NotificationPermissionState
  /** How many buttons a notification can have. Defaults to none. */
  readonly notificationButtons?: number
  /** What a permission prompt answers. Defaults to `granted`. */
  readonly permissionAnswer?: NotificationPermissionState
  /** Defaults to http, https and mailto. */
  readonly isSafeExternalUrl?: (url: string) => boolean
  readonly visible?: boolean
  readonly focused?: boolean
  readonly online?: boolean
  readonly persisted?: boolean
  /** The browser keeps storage only after asking the person, who answers this. */
  readonly persistencePrompt?: "granted" | "denied"
  readonly title?: string
}

export interface FakePlatform {
  readonly platform: Platform
  readonly clock: ManualClock
  readonly notifications: {
    /** Every notification shown, in order. */
    readonly shown: readonly NotificationRequest[]
    /** Tags shown and not yet closed or clicked. */
    openTags(): string[]
    readonly closedTags: readonly string[]
    readonly permissionRequests: number
    setPermission(state: NotificationPermissionState): void
    /** The user clicks a notification that is open, or its button `id`, with `reply` typed. Throws if there is none. */
    click(tag: string, id?: string, reply?: string): void
  }
  readonly badge: {
    /** Every count that reached the screen, in order. */
    readonly applied: readonly number[]
  }
  readonly links: {
    readonly opened: readonly string[]
    readonly refused: readonly string[]
  }
  readonly lifecycle: {
    setVisible(visible: boolean): void
    setFocused(focused: boolean): void
    setOnline(online: boolean): void
    pageHide(persisted: boolean): void
  }
  readonly updates: UpdateFeed
  /** How many times `updater.apply` reached the apply handler. */
  readonly appliedUpdates: number
  setStorageEstimate(estimate: StorageEstimate): void
  dispose(): void
}

const defaultSafeUrl = (url: string): boolean => /^(https?:|mailto:)/i.test(url)

export const createFakePlatform = (options: FakePlatformOptions = {}): FakePlatform => {
  const clock = options.clock ?? manualClock()
  const os = options.os ?? "mac"
  const listeners = <E>() => {
    const set = new Set<(event: E) => void>()
    return {
      add(listener: (event: E) => void): Dispose {
        set.add(listener)
        return () => set.delete(listener)
      },
      emit(event: E) {
        for (const listener of Array.from(set)) listener(event)
      },
    }
  }

  // notifications
  const permission = signal<NotificationPermissionState>(options.notificationPermission ?? "granted")
  const shown: NotificationRequest[] = []
  const open = new Map<string, NotificationRequest>()
  const shownTags = new Set<string>()
  const closedTags: string[] = []
  let permissionRequests = 0
  const clicks = new Set<(click: NotificationClick) => boolean>()
  const close = (tag: string) => {
    if (!open.delete(tag)) return
    closedTags.push(tag)
  }
  const notifications: Notifications = {
    permission,
    async requestPermission() {
      if (permission.peek() !== "default") return permission.peek()
      permissionRequests++
      permission.set(options.permissionAnswer ?? "granted")
      return permission.peek()
    },
    buttons: () => options.notificationButtons ?? 0,
    show(request) {
      if (permission.peek() !== "granted" || shownTags.has(request.tag)) return false
      shownTags.add(request.tag)
      shown.push(request)
      open.set(request.tag, request)
      return true
    },
    close,
    withdraw: close,
    closeWhere(match) {
      for (const [tag, request] of Array.from(open)) if (match(request.data)) close(tag)
    },
    onClick(listener) {
      clicks.add(listener)
      return () => clicks.delete(listener)
    },
  }

  // badge and title
  const badgeCount = signal(0)
  const applied: number[] = []
  const badgeController = createBadgeController({
    clock,
    apply: (count) => {
      applied.push(count)
      badgeCount.set(count)
    },
  })
  const title = signal(options.title ?? "Inline")

  // links
  const opened: string[] = []
  const refused: string[] = []
  const isSafe = options.isSafeExternalUrl ?? defaultSafeUrl

  // storage
  const persisted = signal<boolean | null>(options.persisted ?? false)
  const persistenceRefused = signal(false)
  const estimate = signal<StorageEstimate | null>(null)

  // lifecycle
  const visible = signal(options.visible ?? true)
  const focused = signal(options.focused ?? true)
  const online = signal(options.online ?? true)
  const pageHides = listeners<PageHideEvent>()

  // updater
  const { updater, feed } = createUpdateFeed()
  let appliedUpdates = 0
  feed.setApplyHandler(() => {
    appliedUpdates++
  })

  const platform: Platform = {
    info: {
      os,
      shortcutModifier: os === "mac" || os === "ios" ? "meta" : "ctrl",
    },
    notifications: options.notificationsAvailable === false ? unavailable("no-notification-api") : available(notifications),
    badge: {
      set: (count, setOptions) => badgeController.set(count, setOptions?.immediate === true),
      count: badgeCount,
    },
    links: {
      openExternal(url) {
        if (!isSafe(url)) {
          refused.push(url)
          return false
        }
        opened.push(url)
        return true
      },
    },
    storage: available<PersistentStorage>({
      persisted,
      estimate,
      canRequestSilently: options.persistencePrompt === undefined,
      canPrompt: computed(() => options.persistencePrompt !== undefined && persisted.get() === false && !persistenceRefused.get()),
      async requestPersistence({ prompt = false } = {}) {
        if (prompt && options.persistencePrompt === "granted") persisted.set(true)
        if (prompt && options.persistencePrompt === "denied") persistenceRefused.set(true)
        return persisted.peek() === true
      },
      async refreshEstimate() {},
    }),
    lifecycle: {
      visible,
      focused,
      online,
      onPageHide: pageHides.add,
    },
    window: { setTitle: (next) => title.set(next), title },
    updater,
  }

  return {
    platform,
    clock,
    notifications: {
      shown,
      openTags: () => [...open.keys()],
      closedTags,
      get permissionRequests() {
        return permissionRequests
      },
      setPermission: (state) => permission.set(state),
      click(tag, id, reply) {
        const request = open.get(tag)
        if (!request) throw new Error(`no open notification with tag ${tag}`)
        const action = request.actions?.find((each) => each.id === id)
        if (id !== undefined && !action) throw new Error(`the notification has no button ${id}`)
        close(tag)
        const press = action && { id: action.id, label: action.label, title: request.title, ...(reply !== undefined ? { reply } : {}) }
        for (const listener of Array.from(clicks)) listener({ tag, data: request.data, ...(press ? { press } : {}) })
      },
    },
    badge: { applied },
    links: { opened, refused },
    lifecycle: {
      setVisible(next) {
        batch(() => {
          visible.set(next)
          if (!next) focused.set(false)
        })
      },
      setFocused: (next) => focused.set(next),
      setOnline: (next) => online.set(next),
      pageHide: (persisted) => pageHides.emit({ persisted }),
    },
    updates: feed,
    get appliedUpdates() {
      return appliedUpdates
    },
    setStorageEstimate: (next) => estimate.set(next),
    dispose() {
      badgeController.dispose()
    },
  }
}
