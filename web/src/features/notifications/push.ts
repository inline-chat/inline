/**
 * Web Push: messages for a browser with no Inline tab open. The browser's
 * push service hands them to the service worker (`src/sw/push.ts`); this
 * tells the server where to send them, while the switch is on. While it is
 * off, nothing is asked of the server or of the push service.
 *
 * The browser has one subscription for all tabs. So one tab acts at a time,
 * the leading one (every one once signed out), under a lock, and reads the
 * switch again once it has the lock: whichever comes last is what stays.
 * Everything runs again at each start, which repairs what was lost on either
 * side: the subscription, the server's row, or the server's old key.
 */

import type { UserID } from "@inline/ids"
import { effect, scope, untracked, type Dispose, type ReadSignal } from "@inline/reactive"
import type { PageWorkerNotifier } from "../../sw/notifications"
import type { PushManagerLike, PushSubscriptionLike } from "../../sw/types"

export interface PushSyncOptions {
  readonly worker: Pick<PageWorkerNotifier, "current" | "clearLeftBehind" | "pushManager" | "setPushUser" | "hasPushUser">
  /** `navigator.locks`. */
  readonly locks: { request(name: string, held: () => Promise<unknown>): Promise<unknown> }
  /** Whether this tab acts for the browser. False while it does not know yet who is signed in. */
  readonly leads: ReadSignal<boolean>
  /** Who gets notifications here: the signed-in person, with the switch on and the browser's permission. */
  readonly user: ReadSignal<UserID | undefined>
  /** Read the switch again (`NotificationSwitch.reread`). */
  readonly reread: () => void
  readonly sounds: ReadSignal<boolean>
  readonly connected: ReadSignal<boolean>
  readonly visible: ReadSignal<boolean>
  /** The server's key for pushes (P-256, 65 bytes). Undefined when it sends none. */
  readonly serverKey: () => Promise<Uint8Array<ArrayBuffer> | undefined>
  /** Tell the server. False: it refused, or did not hear. */
  readonly register: (target: { readonly endpoint: string; readonly p256dh: Uint8Array; readonly auth: Uint8Array }) => Promise<boolean>
  readonly unregister: () => Promise<unknown>
  /** Pushes reach this browser from now on, or no longer do. */
  readonly onActive: (active: boolean) => void
  readonly onError: (error: unknown) => void
}

const LOCK = "inline-push"

const sameBytes = (a: ArrayBuffer | null, b: Uint8Array): boolean => {
  const bytes = new Uint8Array(a ?? [])
  return bytes.length === b.length && bytes.every((byte, index) => byte === b[index])
}

export class PushSync {
  readonly #options: PushSyncOptions
  readonly #stop: Dispose
  #last: Promise<void> = Promise.resolve()
  /** The server's key, asked for once per page. */
  #serverKey: Uint8Array<ArrayBuffer> | undefined
  /** Whom, and at which address, this page told the server of. */
  #registered: { readonly user: UserID; readonly endpoint: string } | undefined

  constructor(options: PushSyncOptions) {
    this.#options = options
    const { worker, leads, user, sounds, connected, visible } = options
    this.#stop = scope(() => {
      effect(() => {
        if (!leads.get()) return
        sounds.get()
        // An older worker would show nothing, and the server has to hear of it.
        if (user.get() !== undefined && !(worker.current.get() && connected.get())) return
        untracked(() => this.#sync())
      })
      // What a push left on screen, once the page shows it: also after a short time without a connection, when no page starts.
      effect(() => {
        if (!visible.get()) return
        connected.get()
        untracked(() => void worker.clearLeftBehind().catch(options.onError))
      })
    })
  }

  /** Everything asked for so far is done. */
  get settled(): Promise<void> {
    return this.#last
  }

  dispose(): void {
    this.#stop()
  }

  #sync(): void {
    const { worker, locks, onError } = this.#options
    this.#last = this.#last
      .then(async () => {
        const manager = await worker.pushManager()
        if (manager) await locks.request(LOCK, () => this.#act(manager))
      })
      .catch(onError)
  }

  async #act(manager: PushManagerLike): Promise<void> {
    const { leads, user, reread } = this.#options
    reread()
    if (!leads.peek()) return
    const now = user.peek()
    await (now === undefined ? this.#turnOff(manager) : this.#turnOn(manager, now))
  }

  async #turnOn(manager: PushManagerLike, user: UserID): Promise<void> {
    const { worker, sounds, serverKey, register, onActive } = this.#options
    // First, and written down: the worker ends a subscription that is nobody's.
    await worker.setPushUser({ userId: user, sounds: sounds.peek() })
    this.#serverKey ??= await serverKey()
    if (!this.#serverKey) return
    let subscription = await manager.getSubscription()
    // One made for another key of the server gets nothing any more.
    if (subscription && !sameBytes(subscription.options.applicationServerKey, this.#serverKey)) {
      await subscription.unsubscribe()
      subscription = null
    }
    subscription ??= await manager.subscribe({ userVisibleOnly: true, applicationServerKey: this.#serverKey })
    const { endpoint } = subscription
    if (this.#registered?.user === user && this.#registered.endpoint === endpoint) return
    if (!(await register({ endpoint, ...keysOf(subscription) }))) return
    this.#registered = { user, endpoint }
    onActive(true)
  }

  /**
   * The local end is enough: the push service then refuses what the server sends, which forgets the address. The worker
   * hears of it first: from then on it shows nothing, also when the browser fails to end the subscription.
   */
  async #turnOff(manager: PushManagerLike): Promise<void> {
    const { worker, unregister, onActive, onError } = this.#options
    this.#registered = undefined
    onActive(false)
    const wasOn = await worker.hasPushUser()
    if (wasOn) await worker.setPushUser(undefined).catch(onError)
    const subscription = await manager.getSubscription()
    await subscription?.unsubscribe().catch(onError)
    if (!wasOn && !subscription) return
    await worker.clearLeftBehind()
    await unregister()
  }
}

const keysOf = (subscription: PushSubscriptionLike) => ({
  p256dh: new Uint8Array(subscription.getKey("p256dh") ?? []),
  auth: new Uint8Array(subscription.getKey("auth") ?? []),
})
