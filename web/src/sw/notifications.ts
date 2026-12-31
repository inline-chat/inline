/**
 * Page side of notifications shown through the service worker
 * (`WorkerNotifier` of `@inline/platform`).
 *
 * A notification of the worker's registration outlives its page, unlike a
 * page's own. The page closes what it showed when it goes away, as before; a
 * page that could not (a crash) leaves some behind, and the next page to start
 * closes those: every page holds a lock with its name while it lives.
 *
 * It is ready once the active worker says it is of this page's build or a
 * newer one: an older one may not know what a click is for.
 */

import type { NotificationClick, WorkerNotifier } from "@inline/platform"
import { signal, type ReadSignal } from "@inline/reactive"
import {
  isNotificationMessage,
  isPushUserKept,
  isShownNotification,
  isWorkerMessage,
  notificationOwnerLock,
  type NotificationMessage,
  type PageMessage,
  type PushUser,
  type ShownNotification,
} from "./protocol"
import { hasPushUser, wasPushed } from "./push"
import type { CacheStorageLike, ContainerLike, ContainerMessageEvent, NotificationLike, PushManagerLike, RegistrationLike, ServiceWorkerLike } from "./types"

/** The worker answers within milliseconds; one that has no push does not at all. */
const PUSH_USER_ANSWER_MS = 5_000

export interface WorkerNotifierOptions {
  /** This page's build (`__INLINE_BUILD_ID__`). */
  readonly buildId: string
  /** `navigator.serviceWorker`. */
  readonly container: Pick<ContainerLike, "ready" | "addEventListener">
  /** `navigator.locks`. */
  readonly locks: {
    request(name: string, held: () => Promise<unknown>): Promise<unknown>
    query(): Promise<{ readonly held?: readonly { readonly name?: string }[] }>
  }
  /** `caches`, where the worker keeps what a push told of. */
  readonly caches: Pick<CacheStorageLike, "match">
  readonly origin: string
  readonly visible: () => boolean
  /** Milliseconds since the epoch. */
  readonly now?: () => number
}

/** What Web Push needs of the worker (`features/notifications/push.ts`), besides showing the page's notifications. */
export interface PageWorkerNotifier extends WorkerNotifier {
  /** `ready`, to follow: the active worker is of this page's build or a newer one. */
  readonly current: ReadSignal<boolean>
  /** Close what a page that is gone or a push left on screen. */
  clearLeftBehind(): Promise<void>
  /** Undefined where the browser has no push. Waits until a worker is active. */
  pushManager(): Promise<PushManagerLike | undefined>
  /** Whom pushes are for; nobody when undefined. Resolves once the worker has written it down. */
  setPushUser(user: PushUser | undefined): Promise<void>
  hasPushUser(): Promise<boolean>
}

type Shown = { readonly id: string; onclick: null; onclose: ((event: unknown) => void) | null; close(): void }

export const createWorkerNotifier = (options: WorkerNotifierOptions): PageWorkerNotifier => {
  const { buildId, container, locks, caches, origin } = options
  const now = options.now ?? Date.now
  const owner = crypto.randomUUID()
  let registration: RegistrationLike | undefined
  const ready = signal(false)
  let count = 0
  let onClick: ((click: NotificationClick) => boolean) | undefined
  /** By tag, as the browser has them: one replaces another with its tag. */
  const shown = new Map<string, Shown>()
  const forget = (tag: string, id: string) => {
    if (shown.get(tag)?.id === id) shown.delete(tag)
  }

  const post = (worker: unknown, message: PageMessage) => (worker as ServiceWorkerLike | null)?.postMessage(message)

  const ask = async () => {
    ready.set(false)
    registration = await container.ready
    post(registration.active, { type: "inline-sw:which-build" })
  }

  const clearLeftBehind = async () => {
    const from = await container.ready
    const alive = new Set((await locks.query()).held?.map((lock) => lock.name))
    for (const notification of await from.getNotifications()) {
      const { data } = notification
      if (isShownNotification(data) && data.owner !== "" && !alive.has(notificationOwnerLock(data.owner))) notification.close()
    }
  }

  const told = (message: NotificationMessage, source: unknown) => {
    if (message.type === "inline-sw:notification-gone") {
      const gone = [...shown].find(([, each]) => each.id === message.id)
      if (!gone) return
      shown.delete(gone[0])
      gone[1].onclose?.({})
      return
    }
    const { tag, data, press, until, ask } = message
    if (now() > until) return
    const taken = onClick?.({ tag, data, ...(press ? { press } : {}) }) ?? false
    post(source, { type: "inline-sw:click-answer", ask, taken })
  }

  const kept = new Map<string, () => void>()

  container.addEventListener("message", ({ data, source }: ContainerMessageEvent) => {
    if (isNotificationMessage(data)) told(data, source)
    else if (isPushUserKept(data)) kept.get(data.ask)?.()
    // A worker that is being installed says its build too.
    else if (isWorkerMessage(data) && source === registration?.active) ready.set(data.buildId >= buildId)
  })
  container.addEventListener("controllerchange", () => void ask())
  // Held until the page is gone.
  void locks.request(notificationOwnerLock(owner), () => new Promise(() => undefined)).catch(() => undefined)
  void clearLeftBehind().catch(() => undefined)
  void ask()

  return {
    ready: () => ready.peek(),
    current: ready,
    clearLeftBehind,
    pushManager: async () => (await container.ready).pushManager,
    hasPushUser: () => hasPushUser(caches, origin),
    async setPushUser(user) {
      const { active } = await container.ready
      const ask = crypto.randomUUID()
      const answered = new Promise<void>((resolve, reject) => {
        kept.set(ask, resolve)
        setTimeout(() => reject(new Error("the service worker did not answer")), PUSH_USER_ANSWER_MS)
      })
      post(active, { type: "inline-sw:push-user", ask, ...(user ? { user } : {}) })
      await answered.finally(() => kept.delete(ask))
    },
    onClick: (listener) => void (onClick = listener),
    show(title, { actions, url, click, ...rest }, failed) {
      const id = `${owner}/${++count}`
      const { tag } = rest
      let onScreen: NotificationLike | undefined
      let closed = false
      const data: ShownNotification = { id, owner, url, actions, click }
      const from = registration!
      const show = async () => {
        // A push told of it while the connection was away. This one takes its place, for a page that nobody looks at.
        const { chatId, messageId } = click.data
        const known = click.tag === `chat_${chatId}_message_${messageId}` && (await wasPushed(caches, origin, chatId, messageId))
        if (closed || (known && options.visible())) return
        await from.showNotification(title, {
          ...rest,
          ...(known ? { silent: true } : {}),
          actions: actions.map(({ id: action, label, reply }) =>
            reply === undefined ? { action, title: label } : { action, title: label, type: "text", placeholder: reply },
          ),
          data,
        })
        // The one with this tag may be a later one by now.
        const all = await from.getNotifications({ tag })
        onScreen = all.find((each) => isShownNotification(each.data) && each.data.id === id)
        if (closed) onScreen?.close()
      }
      show().catch(() => {
        forget(tag, id)
        if (!closed) failed()
      })
      const notification: Shown = {
        id,
        onclick: null,
        onclose: null,
        close() {
          closed = true
          forget(tag, id)
          onScreen?.close()
        },
      }
      shown.set(tag, notification)
      return notification
    },
  }
}

/** The notifier of this page, or undefined where the browser has no service workers. */
export const pageWorkerNotifier = (buildId: string): PageWorkerNotifier | undefined => {
  // Absent on an insecure origin and in some private windows.
  const { serviceWorker, locks } = navigator as Partial<Pick<Navigator, "serviceWorker" | "locks">>
  if (!serviceWorker || !locks) return undefined
  return createWorkerNotifier({
    buildId,
    container: serviceWorker as unknown as ContainerLike,
    locks: locks as unknown as WorkerNotifierOptions["locks"],
    caches,
    origin: location.origin,
    visible: () => document.visibilityState === "visible",
  })
}
