/**
 * Translating a chat's messages (Mac `TranslationViewModel`,
 * `TranslationManager`): while the chat's translation is on (a synced
 * per-chat choice, `setDialogTranslation`), the loaded messages written in
 * another language than the reader's are sent to the server in one
 * `translateMessages` per pass, and each shows its translation in place of
 * its text. Turning it off shows the originals again; there is no
 * per-message switch (the Mac has none).
 *
 * - A pass runs a moment after the loaded messages change (opening the chat,
 *   history loading, a new or edited message).
 * - Skipped: messages still sending, without text, already done for this
 *   edit. Own messages are translated too, as on the Mac.
 * - Each request holds at most 100 messages without gaps over 50 (the
 *   server's rule).
 * - Translations live for the session, in memory (the Mac keeps them in its
 *   database; the server answers again from its cache).
 *
 * Framework-free.
 */

import type { DialogRow, Entity, MessageRow, RowKey } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { computed, effect, signal, untracked, type ReadSignal } from "@inline/reactive"
import type { AccountSession } from "@inline/view/features"
import { actionHandle, type ActionHandle } from "@inline/view/features"
import type { LanguageCheck } from "./translation-language"

export type ShownTranslation = { readonly text: string; readonly entities: readonly Entity[] }

export type ChatTranslationOptions = {
  readonly session: Pick<AccountSession, "client" | "intents" | "coreResource">
  readonly chatId: ChatID
  readonly dialog: ReadSignal<DialogRow | undefined>
  /** The chat's loaded messages (the window's row keys and rows). */
  readonly rowKeys: ReadSignal<readonly RowKey[]>
  readonly row: (key: RowKey) => ReadSignal<MessageRow | undefined>
  /** The reader's language (`targetLanguage`). */
  readonly language: () => string
  readonly differs: LanguageCheck
  /** Wait before a pass (ms). Default 300. */
  readonly delayMs?: number
}

/** The server's batch rule: at most 100 IDs, no gap over 50 between neighbours. */
export const translationBatches = (ids: readonly bigint[]): bigint[][] => {
  const sorted = [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const batches: bigint[][] = []
  let current: bigint[] = []
  for (const id of sorted) {
    const last = current.at(-1)
    if (current.length === 100 || (last !== undefined && id - last > 50n)) {
      batches.push(current)
      current = []
    }
    current.push(id)
  }
  if (current.length > 0) batches.push(current)
  return batches
}

const serverId = (row: MessageRow): bigint | undefined => {
  if (!row.messageId) return undefined
  try {
    const id = BigInt(row.messageId)
    return id > 0n ? id : undefined
  } catch {
    return undefined
  }
}

/** Which edit of a message a translation was made from. */
const editKey = (row: MessageRow) => `${row.messageId}:${row.editDate ?? 0}`

export class ChatTranslation {
  readonly #options: ChatTranslationOptions
  /** Translations by `editKey`, for the current language. */
  readonly #shown = signal<ReadonlyMap<string, ShownTranslation>>(new Map())
  /** Edit keys asked about this session (sent, or found to be in the reader's language). */
  readonly #processed = new Set<string>()
  readonly #stop: () => void
  #timer: ReturnType<typeof setTimeout> | undefined
  #language = ""
  #disposed = false
  /** The chat's translation is on. */
  readonly enabled: ReadSignal<boolean>
  /** Bumped when translations arrive: rows read through `translationOf`. */
  readonly version: ReadSignal<number>
  readonly #version = signal(0)

  constructor(options: ChatTranslationOptions) {
    this.#options = options
    this.enabled = computed(() => options.dialog.get()?.translationEnabled === true)
    this.version = this.#version
    // A pass when the loaded messages change, and when the connection comes back (a pass refused offline retries then).
    // An edit or a send landing changes a row, not the list: read each loaded row's edit and state too.
    this.#stop = effect(() => {
      const on = this.enabled.get()
      const keys = options.rowKeys.get()
      const connected = options.session.coreResource.get()?.connection === "connected"
      if (on) {
        for (const key of keys) {
          const row = options.row(key).get()
          void row?.editDate
          void row?.state
        }
      }
      untracked(() => {
        if (!on) {
          this.#reset()
          return
        }
        if (connected) this.#schedule()
      })
    })
  }

  /** The translation to show in place of the row's text, when there is one for its current edit. */
  translationOf(row: MessageRow): ShownTranslation | undefined {
    if (!this.enabled.peek()) return undefined
    return this.#shown.peek().get(editKey(row))
  }

  /** Turn the chat's translation on or off for this account (all its sessions). */
  setEnabled(enabled: boolean): ActionHandle {
    const { client, intents } = this.#options.session
    return actionHandle(
      client.intent({ kind: "setDialogTranslation", chatId: this.#options.chatId, enabled }),
      enabled ? "translate the chat" : "show the original messages",
      { store: client.store, ...(intents ? { tracker: intents } : {}) },
    )
  }

  #reset(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
    this.#processed.clear()
    if (this.#shown.peek().size > 0) {
      this.#shown.set(new Map())
      this.#version.set(this.#version.peek() + 1)
    }
  }

  #schedule(): void {
    if (this.#timer !== undefined || this.#disposed) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.#pass()
    }, this.#options.delayMs ?? 300)
  }

  async #pass(): Promise<void> {
    const options = this.#options
    if (this.#disposed || !this.enabled.peek()) return
    const language = options.language()
    if (language !== this.#language) {
      // Another language: start over.
      this.#language = language
      this.#processed.clear()
      this.#shown.set(new Map())
    }
    const candidates: MessageRow[] = []
    for (const key of options.rowKeys.peek()) {
      const row = options.row(key).peek()
      if (!row || row.state !== "sent" || serverId(row) === undefined || row.text.trim() === "" || row.service !== undefined) continue
      const key2 = editKey(row)
      if (this.#processed.has(key2)) continue
      this.#processed.add(key2)
      candidates.push(row)
    }
    if (candidates.length === 0) return
    const checks = await Promise.all(candidates.map((row) => options.differs(row.text, language).catch(() => false)))
    const wanted = candidates.filter((_, index) => checks[index])
    if (wanted.length === 0 || this.#disposed || !this.enabled.peek()) return
    const byId = new Map(wanted.map((row) => [serverId(row)!, row]))
    for (const batch of translationBatches([...byId.keys()])) {
      const handle = actionHandle(
        options.session.client.intent({
          kind: "translateMessages",
          chatId: options.chatId,
          messageIds: batch.map((id) => String(id) as MessageID),
          language,
        }),
        "translate the messages",
        { store: options.session.client.store },
      )
      const outcome = await handle.outcome
      if (this.#disposed || language !== this.#language) return
      if (outcome.status !== "confirmed") {
        // Let a later pass try these again.
        for (const id of batch) this.#processed.delete(editKey(byId.get(id)!))
        continue
      }
      const next = new Map(this.#shown.peek())
      const answered = new Set<bigint>()
      for (const translation of outcome.translations ?? []) {
        const row = byId.get(BigInt(translation.messageId))
        if (!row || translation.text.trim() === "") continue
        answered.add(BigInt(translation.messageId))
        next.set(editKey(row), { text: translation.text, entities: translation.entities })
      }
      // The server may leave some out (a busy translator): a later pass asks again.
      for (const id of batch) if (!answered.has(id)) this.#processed.delete(editKey(byId.get(id)!))
      this.#shown.set(next)
      this.#version.set(this.#version.peek() + 1)
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#stop()
    if (this.#timer !== undefined) clearTimeout(this.#timer)
  }
}
