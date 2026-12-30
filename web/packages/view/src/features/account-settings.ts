/**
 * The account's own settings (the `userSettings` query: one row the core
 * fetches once per session and keeps live), and the account-wide
 * notification mode the Mac sets in its notification popover:
 *
 * - All: every message.
 * - Any message to you (`mentions`): mentions, direct messages and replies.
 * - Only mentions (`onlyMentions`): mentions and nudges; the Mac also sets
 *   `disableDmNotifications` for it, and clears it for the others.
 * - None.
 *
 * Framework-free.
 */

import type { AccountNotificationMode, RowKey, SettingsRow, UserSettingsPatch, UserSettingsValue } from "@inline/core-protocol"
import { computed, type ReadSignal, type StoreClient } from "@inline/reactive"
import { actionHandle, type ActionHandle, type IntentTracker } from "./intent-outcome"

export type AccountSettingsSession = {
  readonly client: Pick<StoreClient, "subscribe" | "intent" | "store">
  readonly intents?: IntentTracker
}

/** The Mac's choices, in its order, with its words. */
export const ACCOUNT_NOTIFICATION_CHOICES: readonly {
  readonly mode: AccountNotificationMode
  readonly title: string
  readonly description: string
}[] = [
  { mode: "all", title: "All", description: "Receive notifications for every message" },
  { mode: "mentions", title: "Any message to you", description: "Mentions, direct messages, and replies to you" },
  { mode: "onlyMentions", title: "Only mentions", description: "Mentions and nudges still notify you" },
  { mode: "none", title: "None", description: "Zero notifications" },
]

export class AccountSettings {
  readonly #session: AccountSettingsSession
  readonly #unsubscribe: () => void
  /** The settings row once the device has it. */
  readonly row: ReadSignal<SettingsRow | undefined>
  /** The account-wide notification mode; `all` until the row is here (the Mac default). `importantOnly` reads as `mentions`. */
  readonly notificationMode: ReadSignal<AccountNotificationMode>

  constructor(session: AccountSettingsSession) {
    this.#session = session
    const handle = session.client.subscribe({ kind: "userSettings" })
    this.#unsubscribe = () => handle.unsubscribe()
    const store = session.client.store
    this.row = computed(() => {
      const key = handle.list.get()[0] as RowKey | undefined
      const row = key ? store.rowByKey(key).get() : undefined
      return (row as SettingsRow | undefined)?.kind === "settings" ? (row as SettingsRow) : undefined
    })
    this.notificationMode = computed(() => {
      const { mode = "all", disableDmNotifications } = this.row.get()?.notifications ?? {}
      // How the server answers "only mentions", for clients from before that mode.
      if (mode === "mentions" && disableDmNotifications) return "onlyMentions"
      return mode === "importantOnly" ? "mentions" : mode
    })
  }

  /** Whether other people find this account by username in global search (Mac Privacy > Discovery). Default on. */
  get appearInGlobalSearch(): ReadSignal<boolean> {
    return (this.#discoverable ??= computed(() => this.row.get()?.privacy?.appearInGlobalSearch ?? true))
  }

  #discoverable: ReadSignal<boolean> | undefined

  /** Whether a reaction to one of the account's messages notifies (Mac Notify Me For > Reactions). Default on, as on the server. */
  get reactionNotifications(): ReadSignal<boolean> {
    return (this.#reactions ??= computed(() => this.row.get()?.notifications?.reactions ?? true))
  }

  #reactions: ReadSignal<boolean> | undefined

  setReactionNotifications(on: boolean): ActionHandle {
    return this.#notifications({ reactions: on })
  }

  /** Whether voice messages the account sends are transcribed (Mac Privacy > Voice Messages). Default on. */
  get transcribeVoiceMessages(): ReadSignal<boolean> {
    return (this.#transcribes ??= computed(() => this.row.get()?.privacy?.transcribeVoiceMessages ?? true))
  }

  #transcribes: ReadSignal<boolean> | undefined

  /** Whether everyone sees the account's local time, or nobody (Mac Privacy > Time Zone). Default on. */
  get shareTimeZone(): ReadSignal<boolean> {
    return (this.#sharesTime ??= computed(() => this.row.get()?.privacy?.shareTimeZone ?? true))
  }

  #sharesTime: ReadSignal<boolean> | undefined

  /** The people the rule makes an exception for stay as they are. */
  setShareTimeZone(on: boolean): ActionHandle {
    return this.#privacy({ shareTimeZone: on })
  }

  /** The way a finger moves a message to reply to it: 1 to the right, -1 to the left (Mac `MessageSwipeToReplyDirection`). Default left. */
  get swipeToReply(): ReadSignal<1 | -1> {
    return (this.#swipe ??= computed(() => (this.row.get()?.messageGestures?.swipeToReplyDirection === "leftToRight" ? 1 : -1)))
  }

  #swipe: ReadSignal<1 | -1> | undefined

  setAppearInGlobalSearch(on: boolean): ActionHandle {
    return this.#privacy({ appearInGlobalSearch: on })
  }

  setTranscribeVoiceMessages(on: boolean): ActionHandle {
    return this.#privacy({ transcribeVoiceMessages: on })
  }

  #privacy(patch: NonNullable<UserSettingsPatch["privacy"]>): ActionHandle {
    const { client, intents } = this.#session
    return actionHandle(client.intent({ kind: "updateUserSettings", patch: { privacy: patch } }), "change your privacy", {
      store: client.store,
      ...(intents ? { tracker: intents } : {}),
    })
  }

  /** Change the account-wide mode. The core keeps it through restarts and retries until the server has it. */
  setNotificationMode(mode: AccountNotificationMode): ActionHandle {
    return this.#notifications({ mode, disableDmNotifications: mode === "onlyMentions" })
  }

  #notifications(patch: NonNullable<UserSettingsValue["notifications"]>): ActionHandle {
    const { client, intents } = this.#session
    return actionHandle(client.intent({ kind: "updateUserSettings", patch: { notifications: patch } }), "change your notifications", {
      store: client.store,
      ...(intents ? { tracker: intents } : {}),
    })
  }

  dispose(): void {
    this.#unsubscribe()
  }
}
