/**
 * `ChatTranslation` and the language detection loaded once the chat's
 * translation is on, so a chat's first frame does not carry them. Off, a
 * chat needs only what this holds: whether it is on (the dialog's synced
 * flag) and the switch. Turned on, or opened with it on, the code loads and
 * the first pass runs; that pass waits for its own delay anyway, and
 * translations come from the server, so no frame waits for the chunk.
 *
 * Framework-free.
 */

import type { ChatID } from "@inline/ids"
import { computed, effect, signal, untracked, type ReadSignal } from "@inline/reactive"
import type { MessageRow } from "@inline/core-protocol"
import { actionHandle, type AccountSession, type ActionHandle } from "@inline/view/features"
import type { ChatTranslation, ChatTranslationOptions, ShownTranslation } from "./chat-translation"

/** Turn a chat's translation on or off for this account (all its sessions). */
export const setChatTranslation = (
  session: Pick<AccountSession, "client" | "intents">,
  chatId: ChatID,
  enabled: boolean,
): ActionHandle => {
  const { client, intents } = session
  return actionHandle(
    client.intent({ kind: "setDialogTranslation", chatId, enabled }),
    enabled ? "translate the chat" : "show the original messages",
    { store: client.store, ...(intents ? { tracker: intents } : {}) },
  )
}

/** `language` and `differs` default to the reader's browser languages and the shared detector. */
export type LazyChatTranslationOptions = Omit<ChatTranslationOptions, "language" | "differs"> &
  Partial<Pick<ChatTranslationOptions, "language" | "differs">>

export class LazyChatTranslation {
  readonly #options: LazyChatTranslationOptions
  readonly #loaded = signal<ChatTranslation | undefined>(undefined)
  readonly #stop: () => void
  #loading = false
  #disposed = false
  /** The chat's translation is on. */
  readonly enabled: ReadSignal<boolean>
  /** Bumped when translations arrive: rows read through `translationOf`. */
  readonly version: ReadSignal<number>

  constructor(options: LazyChatTranslationOptions) {
    this.#options = options
    this.enabled = computed(() => options.dialog.get()?.translationEnabled === true)
    this.version = computed(() => this.#loaded.get()?.version.get() ?? 0)
    // Load on the first time it is on; the loaded model follows the flag from then on.
    this.#stop = effect(() => {
      if (!this.enabled.get()) return
      untracked(() => void this.#load())
    })
  }

  /** The translation to show in place of the row's text, when there is one for its current edit. */
  translationOf(row: MessageRow): ShownTranslation | undefined {
    return this.#loaded.peek()?.translationOf(row)
  }

  setEnabled(enabled: boolean): ActionHandle {
    return setChatTranslation(this.#options.session, this.#options.chatId, enabled)
  }

  async #load(): Promise<void> {
    if (this.#loading || this.#disposed) return
    this.#loading = true
    try {
      const [{ ChatTranslation }, { sharedLanguageCheck, targetLanguage }] = await Promise.all([
        import("./chat-translation"),
        import("./translation-language"),
      ])
      if (this.#disposed) return
      this.#loaded.set(
        new ChatTranslation({
          ...this.#options,
          language:
            this.#options.language ?? (() => targetLanguage(typeof navigator === "undefined" ? [] : navigator.languages)),
          differs: this.#options.differs ?? sharedLanguageCheck(),
        }),
      )
    } catch {
      // A failed chunk load: turning it on again tries again.
      this.#loading = false
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#stop()
    this.#loaded.peek()?.dispose()
  }
}
