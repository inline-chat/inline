/**
 * Pushes from the server, in the worker: what is new in a chat while no page
 * is connected. The server sends none to a browser with a connected page,
 * which shows its own (`notifications.ts`).
 *
 * Every push shows something: browsers take the subscription away from a site
 * whose pushes show nothing. The exception is a browser where nobody is signed
 * in with notifications on. That one shows no text of an account and ends its
 * subscription.
 *
 * A conversation has one notification, under the tag the page uses too, so one
 * replaces the other. A notification of a push has no buttons: nobody is there
 * to send what they would.
 */

import {
  META_CACHE,
  PUSH_OWNER,
  PUSH_USER_PATH,
  PUSHED_PATH,
  type Pushed,
  type PushUser,
  type ShownNotification,
} from "./protocol"
import type { CacheStorageLike, PushEventLike, ServiceWorkerScopeLike } from "./types"

/** As for the page's (`BURST_MS` of `@inline/platform`): a chat's next message this soon after the last makes no sound. */
const BURST_MS = 10_000
/** How many pushes are remembered. A page asks about the messages of the last two minutes. */
const REMEMBERED = 100

const noop = (): void => undefined

/** What the server sends (`buildWebPushText` in `server/src/modules/notifications/sendToUser.ts`). All of it may be missing. */
interface PushText {
  readonly userId?: string
  readonly kind?: "message" | "reaction"
  readonly chatId?: string
  /** For a reaction, the message it is on. */
  readonly messageId?: string
  readonly title?: string
  readonly body?: string
  readonly silent?: boolean
  readonly urgent?: boolean
}

const textOf = (event: PushEventLike): PushText => {
  try {
    return (event.data?.json() ?? {}) as PushText
  } catch {
    return {}
  }
}

const read = async (caches: Pick<CacheStorageLike, "match">, url: string): Promise<unknown> => {
  try {
    return await (await caches.match(url, { cacheName: META_CACHE }))?.json()
  } catch {
    return undefined
  }
}

const readPushed = async (caches: Pick<CacheStorageLike, "match">, origin: string): Promise<readonly Pushed[]> => {
  const kept = await read(caches, new URL(PUSHED_PATH, origin).href)
  return Array.isArray(kept) ? (kept as readonly Pushed[]) : []
}

/** For a page: whether anybody is written down (`inline-sw:push-user`). */
export const hasPushUser = async (caches: Pick<CacheStorageLike, "match">, origin: string): Promise<boolean> =>
  Boolean(await read(caches, new URL(PUSH_USER_PATH, origin).href))

/** For a page: whether a push told of this message. */
export const wasPushed = async (caches: Pick<CacheStorageLike, "match">, origin: string, chatId: unknown, messageId: unknown): Promise<boolean> =>
  (await readPushed(caches, origin)).some((each) => each.chatId === chatId && each.messageId === messageId)

export interface PushHandler {
  /** Whom pushes are for; nobody when undefined, which forgets what they told of too. Resolves once it is written down. */
  setUser(user: PushUser | undefined): Promise<void>
}

export const handlePush = (scope: ServiceWorkerScopeLike): PushHandler => {
  const { origin } = scope.location
  const userUrl = new URL(PUSH_USER_PATH, origin).href
  const pushedUrl = new URL(PUSHED_PATH, origin).href
  const write = async (url: string, value: unknown): Promise<void> => {
    const cache = await scope.caches.open(META_CACHE)
    await cache.put(url, new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } }))
  }

  const pushed = async (event: PushEventLike): Promise<void> => {
    const user = (await read(scope.caches, userUrl)) as PushUser | undefined
    if (!user) {
      await (await scope.registration.pushManager?.getSubscription())?.unsubscribe()
      return
    }
    const { userId = user.userId, kind = "message", chatId, messageId, title = "Inline", body = "You have a new message", silent, urgent } = textOf(event)
    // Sent before another person signed in here and took the subscription over.
    if (userId !== user.userId) return

    const now = Date.now()
    const before = await readPushed(scope.caches, origin)
    const burst = !urgent && before.some((each) => each.chatId === chatId && now - each.at < BURST_MS)
    const tag = chatId === undefined ? "inline" : `chat_${chatId}`
    const chat = chatId === undefined ? "/" : `/c/${chatId}`
    const data: ShownNotification = {
      id: `${PUSH_OWNER}/${now}/${messageId ?? ""}`,
      owner: PUSH_OWNER,
      url: messageId === undefined ? chat : `${chat}/m/${messageId}`,
      actions: [],
      click: {
        tag: messageId === undefined ? tag : `${tag}_${kind}_${messageId}`,
        title,
        data: { kind: "message", userId, ...(chatId === undefined ? {} : { chatId }), ...(messageId === undefined ? {} : { messageId }) },
      },
    }
    await scope.registration.showNotification(title, {
      tag,
      body,
      icon: "/icon-192.png",
      ...(burst ? {} : { renotify: true }),
      ...(burst || (!urgent && (silent || !user.sounds)) ? { silent: true } : {}),
      ...(urgent ? { requireInteraction: true } : {}),
      data,
    })
    if (chatId === undefined) return
    const told: Pushed = { chatId, at: now, ...(kind === "message" && messageId !== undefined ? { messageId } : {}) }
    await write(pushedUrl, [...before, told].slice(-REMEMBERED))
  }

  // One after the other: each reads what the last one wrote.
  let last: Promise<unknown> = Promise.resolve()
  scope.addEventListener("push", (event) => {
    last = last.then(() => pushed(event)).catch(noop)
    event.waitUntil(last)
  })

  return {
    async setUser(user) {
      if (user) return write(userUrl, user)
      const cache = await scope.caches.open(META_CACHE)
      await Promise.all([cache.delete(userUrl), cache.delete(pushedUrl)])
    },
  }
}
