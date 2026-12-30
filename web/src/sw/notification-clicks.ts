/**
 * Clicks on notifications, in the worker. The pages show them
 * (`notifications.ts`) and do what a click asks for; the worker finds the
 * page: the window that is at the notification's chat already, else the one
 * used last, one after the other until one takes the click. Then it focuses
 * that window, unless the button does its work without one. With no window
 * left it opens one at the notification's address.
 *
 * Browsers let a click focus or open a window once, and for about a second
 * in Firefox, so a window has less than that to answer. One that is late does
 * nothing with it (`until`): no button acts twice.
 */

import { isShownNotification, type NotificationMessage, type NotificationPress, type ShownNotification } from "./protocol"
import type { ClientLike, NotificationEventLike, ServiceWorkerScopeLike } from "./types"

export const CLICK_ANSWER_MS = 800
/** A button that needs no window can wait for a busy one. */
export const PRESS_ANSWER_MS = 3_000

const noop = (): void => undefined

/** `/c/5` of `/c/5/m/51`: the chat an address is in. */
const chatPath = (path: string): string | undefined => /^\/c\/[^/]+/.exec(path)?.[0]

const pressOf = (shown: ShownNotification, { action, reply }: NotificationEventLike): NotificationPress | undefined => {
  const pressed = shown.actions.find((each) => each.id === action)
  if (!pressed) return undefined
  const typed = pressed.reply !== undefined && reply ? { reply } : {}
  return { id: pressed.id, label: pressed.label, title: shown.click.title, ...typed }
}

export interface NotificationClicks {
  /** A window said whether it took a click. */
  answered(ask: string, taken: boolean): void
}

export const handleNotificationClicks = (scope: ServiceWorkerScopeLike): NotificationClicks => {
  const asked = new Map<string, (taken: boolean) => void>()

  const windows = (): Promise<readonly ClientLike[]> => scope.clients.matchAll({ type: "window", includeUncontrolled: true })

  const tell = (clients: readonly ClientLike[], shown: ShownNotification): void => {
    const message: NotificationMessage = { type: "inline-sw:notification-gone", id: shown.id }
    for (const client of clients) client.postMessage(message)
  }

  const take = (client: ClientLike, shown: ShownNotification, press: NotificationPress | undefined, ms: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const ask = `${shown.id}/${client.id}`
      const settle = (taken: boolean): void => {
        if (asked.delete(ask)) resolve(taken)
      }
      asked.set(ask, settle)
      scope.setTimeout(() => settle(false), ms)
      const { tag, data } = shown.click
      const message: NotificationMessage = {
        type: "inline-sw:notification-click",
        ask,
        until: Date.now() + ms,
        tag,
        data,
        ...(press ? { press } : {}),
      }
      client.postMessage(message)
    })

  /** Most recently used first, as the browser lists them, after those at the chat. */
  const inOrder = (clients: readonly ClientLike[], shown: ShownNotification): readonly ClientLike[] => {
    const chat = chatPath(shown.url)
    const there = (client: ClientLike): boolean => chat !== undefined && chatPath(new URL(client.url).pathname) === chat
    return [...clients.filter(there), ...clients.filter((client) => !there(client))]
  }

  const clicked = async (event: NotificationEventLike): Promise<void> => {
    const { notification } = event
    // Closed first: a button is pressed once.
    notification.close()
    const shown = notification.data
    if (!isShownNotification(shown)) return
    const press = pressOf(shown, event)
    const opens = !press || (press.reply === undefined && shown.actions.some((each) => each.id === press.id && each.reply !== undefined))
    const clients = await windows()
    tell(clients, shown)
    for (const client of inOrder(clients, shown)) {
      if (!(await take(client, shown, press, opens ? CLICK_ANSWER_MS : PRESS_ANSWER_MS))) continue
      if (opens) await client.focus?.()
      return
    }
    // Nobody is there to send it. The text stays where it can be read, not in an address.
    if (press?.reply !== undefined) return keepReply(shown, `${shown.click.tag}.notice`, press.reply)
    const url = new URL(shown.url, scope.location.origin)
    if (url.origin === scope.location.origin) await scope.clients.openWindow(url.href)
    // The new window knows nothing of it. A click once that is up puts it in the chat's draft.
    const { tag, data } = shown.click
    if (typeof data.unsent === "string") await keepReply(shown, tag, data.unsent)
  }

  const keepReply = (shown: ShownNotification, tag: string, reply: string): Promise<void> => {
    const click = { ...shown.click, tag, data: { ...shown.click.data, unsent: reply } }
    const data: ShownNotification = { ...shown, id: `${shown.id}.notice`, owner: "", actions: [], click }
    return scope.registration.showNotification(shown.click.title, {
      tag,
      body: `Couldn’t send “${reply}”. Open the chat to try again.`,
      silent: true,
      data,
    })
  }

  scope.addEventListener("notificationclick", (event) => event.waitUntil(clicked(event).catch(noop)))
  scope.addEventListener("notificationclose", (event) => {
    const shown = event.notification.data
    if (isShownNotification(shown)) event.waitUntil(windows().then((clients) => tell(clients, shown)).catch(noop))
  })

  return { answered: (ask, taken) => asked.get(ask)?.(taken) }
}
