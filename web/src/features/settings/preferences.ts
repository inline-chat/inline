/**
 * Local preferences: the settings that are neither appearance (the
 * `AppearanceController` in `@inline/ui/theme` owns those) nor synced. One
 * object in local storage; the browser's `storage` event carries a change to
 * the other tabs.
 *
 * Defaults and meanings follow the Mac app (`AppSettings.swift`).
 */

import { computed, signal, type ReadSignal, type Signal } from "@inline/reactive"

/** Device-wide, like appearance: these are chosen per device on the Mac too. */
export const PREFERENCES_STORAGE_KEY = "inline.preferences"

/** Same values as `SendKey` in `@inline/composer`. */
export type SendKey = "enter" | "modEnter"

export type Preferences = {
  /** Enter sends (Shift+Enter is a new line), or Cmd/Ctrl+Enter sends. Mac `sendsWithCmdEnter`. */
  readonly sendKey: SendKey
  /** The composer's `spellcheck`. Mac `checkSpellingWhileTyping`. */
  readonly spellCheck: boolean
  /** Reply threads open in the other pane, keeping the chat visible. Mac `openReplyThreadsInSidePane`. */
  readonly replyThreadsInSidePane: boolean
  /** An agent's model, folder and permissions show under the composer. Mac "Show Agent Controls". */
  readonly agentControls: boolean
  /** Notifications play the system sound. Mac `!disableNotificationSound`. */
  readonly notificationSounds: boolean
  /** The unread badge in the tab title, the tab icon and the app icon. Mac `showDockBadgeUnreadDMs`. */
  readonly appBadge: boolean
}

export const DEFAULT_PREFERENCES: Preferences = {
  sendKey: "enter",
  spellCheck: true,
  replyThreadsInSidePane: false,
  agentControls: true,
  notificationSounds: true,
  appBadge: true,
}

/** Never throws: a missing or damaged value takes its default. */
export const parsePreferences = (stored: string | null | undefined): Preferences => {
  const record = (() => {
    try {
      return JSON.parse(stored ?? "null") as Partial<Record<keyof Preferences, unknown>> | null
    } catch {
      return null
    }
  })()
  const on = (key: Exclude<keyof Preferences, "sendKey">) => {
    const value = record?.[key]
    return typeof value === "boolean" ? value : DEFAULT_PREFERENCES[key]
  }
  return {
    sendKey: record?.sendKey === "modEnter" ? "modEnter" : "enter",
    spellCheck: on("spellCheck"),
    replyThreadsInSidePane: on("replyThreadsInSidePane"),
    agentControls: on("agentControls"),
    notificationSounds: on("notificationSounds"),
    appBadge: on("appBadge"),
  }
}

export class PreferencesStore {
  readonly #storage: Pick<Storage, "getItem" | "setItem"> | undefined
  readonly #value: Signal<Preferences>

  readonly sendKey: ReadSignal<SendKey> = computed(() => this.#value.get().sendKey)
  readonly spellCheck: ReadSignal<boolean> = computed(() => this.#value.get().spellCheck)
  readonly replyThreadsInSidePane: ReadSignal<boolean> = computed(() => this.#value.get().replyThreadsInSidePane)
  readonly agentControls: ReadSignal<boolean> = computed(() => this.#value.get().agentControls)
  readonly notificationSounds: ReadSignal<boolean> = computed(() => this.#value.get().notificationSounds)
  readonly appBadge: ReadSignal<boolean> = computed(() => this.#value.get().appBadge)

  /** Without storage the choices last as long as the page. */
  constructor(storage?: Pick<Storage, "getItem" | "setItem">) {
    let stored: string | null | undefined
    try {
      stored = storage?.getItem(PREFERENCES_STORAGE_KEY)
    } catch {
      // Blocked: the defaults.
    }
    this.#storage = storage
    this.#value = signal(parsePreferences(stored))
  }

  set<K extends keyof Preferences>(key: K, value: Preferences[K]): void {
    this.#value.set({ ...this.#value.peek(), [key]: value })
    try {
      this.#storage?.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(this.#value.peek()))
    } catch {
      // A full or blocked store: the choice lasts as long as the page.
    }
  }

  /** Another tab changed storage (the window's `storage` event). */
  storageChanged(event: { readonly key: string | null; readonly newValue: string | null }): void {
    if (event.key === PREFERENCES_STORAGE_KEY) this.#value.set(parsePreferences(event.newValue))
  }
}
