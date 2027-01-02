/**
 * Settings > Notifications: whether this browser shows notifications. Off
 * until a person turns it on here, also where the browser already allows
 * them. Kept as the user ID that turned it on, so it is on for that account
 * only, and under a key of its own, which a tab with an older build leaves
 * alone.
 */

import type { UserID } from "@inline/ids"
import type { Capability, NotificationPermissionState, Notifications } from "@inline/platform"
import { computed, signal, type ReadSignal, type Signal } from "@inline/reactive"

export const NOTIFICATIONS_STORAGE_KEY = "inline.notifications"

export type PermissionState = NotificationPermissionState | "unavailable" | "needsHomeScreen"

export type NotificationSwitchOptions = {
  readonly notifications: Capability<Notifications>
  /** Who is signed in. */
  readonly account: ReadSignal<UserID | undefined>
  /** Without it the choice lasts as long as the page. */
  readonly storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">
  /** The browser can tell of messages with no Inline tab open (`push.ts`). */
  readonly whenClosed?: boolean
  /** An iPhone or iPad where Inline is not on the Home Screen: only there do they allow notifications. */
  readonly needsHomeScreen?: boolean
}

export class NotificationSwitch {
  readonly #options: NotificationSwitchOptions
  /** The user ID that turned it on. */
  readonly #owner: Signal<string | null>

  /** `unavailable` or `needsHomeScreen` where the page has no notifications. */
  readonly permission: ReadSignal<PermissionState>
  readonly whenClosed: boolean
  /** The signed-in person turned it on. While false, no message or reaction notifies. */
  readonly chosen: ReadSignal<boolean> = computed(() => {
    const owner = this.#owner.get()
    return owner !== null && owner === this.#options.account.get()
  })
  /** What the switch shows: chosen, and the browser allows it. */
  readonly on: ReadSignal<boolean> = computed(() => this.chosen.get() && this.permission.get() === "granted")

  constructor(options: NotificationSwitchOptions) {
    this.#options = options
    const { notifications } = options
    this.permission = notifications.available ? notifications.permission : signal<PermissionState>(options.needsHomeScreen ? "needsHomeScreen" : "unavailable")
    this.whenClosed = options.whenClosed === true
    this.#owner = signal(this.#stored(null))
  }

  /** Read the choice again: another tab's change may not have been heard of yet. */
  reread(): void {
    this.#owner.set(this.#stored(this.#owner.peek()))
  }

  /** From a click or a key press: browsers refuse the question without one. A refusal leaves it off. */
  async turnOn(): Promise<void> {
    const { notifications, account } = this.#options
    const me = account.peek()
    if (me === undefined || !notifications.available) return
    if ((await notifications.requestPermission()) !== "granted") return
    // Signed out while the browser asked.
    if (account.peek() === me) this.#write(me)
  }

  turnOff(): void {
    this.#write(null)
  }

  /** Another tab changed storage (the window's `storage` event). */
  storageChanged(event: { readonly key: string | null; readonly newValue: string | null }): void {
    // Without a key, all of it was cleared.
    if (event.key === NOTIFICATIONS_STORAGE_KEY || event.key === null) this.#owner.set(event.newValue)
  }

  /** `otherwise`: without a store. */
  #stored(otherwise: string | null): string | null {
    const { storage } = this.#options
    try {
      return storage ? storage.getItem(NOTIFICATIONS_STORAGE_KEY) : otherwise
    } catch {
      return otherwise
    }
  }

  #write(owner: UserID | null): void {
    this.#owner.set(owner)
    try {
      if (owner === null) this.#options.storage?.removeItem(NOTIFICATIONS_STORAGE_KEY)
      else this.#options.storage?.setItem(NOTIFICATIONS_STORAGE_KEY, owner)
    } catch {
      // A full or blocked store: the choice lasts as long as the page.
    }
  }
}
