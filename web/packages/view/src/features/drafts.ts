/**
 * A session's composer drafts on their way to the core.
 *
 * A draft is safe once its save commits. One a page closed over before the
 * core took it is saved again at the next start (`restore`). One the core refuses (a full disk)
 * is kept as the UI store's own row: the chat still opens with it and the
 * sidebar still shows it in this window, until a later save or send for the
 * chat commits. It goes with the window, so it counts as unsaved work.
 *
 * What a chat's composer was left with besides its draft is here too: an
 * unfinished edit, the reply target, and "Send as Silent" (the Mac keeps them
 * in `ChatState`). The app gives a place on the device for them (`keepIn`), so
 * they are there after a reload; without one they last as long as the page.
 */

import { rowKey, type DraftRow, type Entity, type TxId, type UnseenDraft } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal, type Clock, type Signal, type StoreClient } from "@inline/reactive"

/** An edit a chat was left with: which message, and its text as typed so far. `mayBeEmpty`: something else is left of the message. */
export type UnfinishedEdit = {
  readonly messageId: MessageID
  readonly text: string
  readonly entities: readonly Entity[]
  readonly mayBeEmpty?: boolean
}

/** What a chat's composer holds besides its draft. */
export type ComposerState = { readonly edit?: UnfinishedEdit; readonly reply?: MessageID; readonly silent?: boolean }

/** Where composers' states outlive the page. Synchronous: a chat opens with its state in the first frame. */
export type ComposerStates = {
  read(chatId: ChatID): ComposerState
  /** Replace the chat's state. False when it could not be kept. */
  write(chatId: ChatID, state: ComposerState): boolean
}

/** How long after the last change a composer's state is written. */
const KEEP_AFTER_MS = 300

export class DraftSaves {
  readonly #client: StoreClient
  readonly #clock: Pick<Clock, "setTimeout" | "clearTimeout">
  /**
   * Edits left by going to another chat, for the composer that shows the chat
   * next (the Mac keeps them with the chat's state). `recall` fills this in.
   */
  readonly unfinishedEdits = new Map<ChatID, UnfinishedEdit>()
  /** The messages being replied to in chats left by going to another, for the same composer. */
  readonly leftReplies = new Map<ChatID, MessageID>()
  #states: ComposerStates | undefined
  /** The composers showing each chat, and what each holds. */
  readonly #held = new Map<ChatID, Set<() => ComposerState>>()
  /** What this page last read or wrote for each chat. Only a change of its own is written, or one tab would undo another's. */
  readonly #known = new Map<ChatID, string>()
  /** Chats whose state is only in this page: there is no place for it, or it was full. */
  readonly #onlyHere = new Set<ChatID>()
  readonly #timers = new Map<ChatID, ReturnType<Clock["setTimeout"]>>()
  readonly #silent = new Map<ChatID, Signal<boolean>>()
  /** The refused draft shown for a chat. The store drops its row by itself when the core sends one. */
  readonly #kept = new Map<ChatID, { readonly tx: TxId; readonly revision: number }>()

  constructor(client: StoreClient, clock?: Pick<Clock, "setTimeout" | "clearTimeout">) {
    this.#client = client
    this.#clock = clock ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (handle) => clearTimeout(handle as number) }
  }

  /** Keep composers' states there. Call before any chat opens. */
  keepIn(states: ComposerStates): void {
    this.#states = states
  }

  /** A composer is about to show the chat: have what it was left with, also by an earlier page or another tab. */
  recall(chatId: ChatID): void {
    // A composer that shows it already holds its state; what another pane left is in the maps.
    if (!this.#states || this.#held.has(chatId) || this.#onlyHere.has(chatId)) return
    const state = this.#states.read(chatId)
    if (state.edit) this.unfinishedEdits.set(chatId, state.edit)
    else this.unfinishedEdits.delete(chatId)
    if (state.reply) this.leftReplies.set(chatId, state.reply)
    else this.leftReplies.delete(chatId)
    this.silent(chatId).set(state.silent ?? false)
    this.#known.set(chatId, JSON.stringify(this.#stateOf(chatId)))
  }

  /** A composer shows the chat and holds `state()`: say when that changed, and let go of it when the composer closes. */
  hold(chatId: ChatID, state: () => ComposerState): { changed(): void; release(): void } {
    let composers = this.#held.get(chatId)
    if (!composers) this.#held.set(chatId, (composers = new Set()))
    composers.add(state)
    return {
      changed: () => {
        if (!composers.has(state)) return
        this.#stopTimer(chatId)
        this.#timers.set(chatId, this.#clock.setTimeout(() => this.keep(chatId), KEEP_AFTER_MS))
      },
      release: () => {
        if (!composers.delete(state)) return
        if (composers.size === 0) this.#held.delete(chatId)
        this.keep(chatId)
      },
    }
  }

  /** Write what the chat's composers hold and were left with, if it changed here. */
  keep(chatId: ChatID): void {
    this.#stopTimer(chatId)
    const state = this.#stateOf(chatId)
    const text = JSON.stringify(state)
    if (text === (this.#known.get(chatId) ?? "{}")) return
    if (this.#states?.write(chatId, state)) {
      this.#known.set(chatId, text)
      this.#onlyHere.delete(chatId)
    } else {
      this.#onlyHere.add(chatId)
    }
  }

  /** The page may be going away. */
  flush(): void {
    for (const chatId of new Set([...this.#held.keys(), ...this.#timers.keys()])) this.keep(chatId)
  }

  #stateOf(chatId: ChatID): ComposerState {
    const composers = [...(this.#held.get(chatId) ?? [])].map((state) => state())
    const edit = composers.find((state) => state.edit)?.edit ?? this.unfinishedEdits.get(chatId)
    const reply = composers.find((state) => state.reply)?.reply ?? this.leftReplies.get(chatId)
    return {
      ...(edit ? { edit } : {}),
      ...(reply ? { reply } : {}),
      ...(this.#silent.get(chatId)?.peek() ? { silent: true } : {}),
    }
  }

  #stopTimer(chatId: ChatID): void {
    const timer = this.#timers.get(chatId)
    if (timer === undefined) return
    this.#timers.delete(chatId)
    this.#clock.clearTimeout(timer)
  }

  /** Save a draft an earlier page closed over, and show it until the core has it. */
  restore(chatId: ChatID, text: string, entities: readonly Entity[] | undefined, revision: number, unseen?: UnseenDraft): TxId {
    return this.#save(chatId, text, entities, revision, unseen, true).tx
  }

  /** Settles once the store has the draft's row as this save left it, also when the core refused it. */
  save(chatId: ChatID, text: string, entities: readonly Entity[] | undefined, revision: number, unseen?: UnseenDraft): Promise<void> {
    return this.#save(chatId, text, entities, revision, unseen, false).done
  }

  #save(
    chatId: ChatID,
    text: string,
    entities: readonly Entity[] | undefined,
    revision: number,
    unseen: UnseenDraft | undefined,
    shown: boolean,
  ): { readonly tx: TxId; readonly done: Promise<void> } {
    const draft = { text, ...(entities && entities.length > 0 ? { entities: [...entities] } : {}), revision }
    const blank = text.trim().length === 0 && !draft.entities
    const row: DraftRow = { kind: "draft", id: chatId, ...draft }
    const handle = this.#client.intent({ kind: "saveDraft", chatId, ...draft, ...(unseen ? { unseen } : {}) }, shown && !blank ? [{ row }] : [])
    const done = handle.then(
      (result) => {
        if (result.status === "accepted" || result.status === "confirmed") return this.committed(chatId, revision)
        if ((this.#kept.get(chatId)?.revision ?? 0) > revision) return
        this.#drop(chatId)
        if (blank) return
        this.#client.store.addOverlay(handle.tx, [{ row }])
        this.#kept.set(chatId, { tx: handle.tx, revision })
      },
      // The session closed.
      () => {},
    )
    return { tx: handle.tx, done }
  }

  /** A save, or a send, made from `revision` of the chat's draft is durable. */
  committed(chatId: ChatID, revision: number): void {
    const kept = this.#kept.get(chatId)
    if (kept && kept.revision <= revision) this.#drop(chatId)
  }

  /** "Send as Silent" in a chat: one value for the session, shared by every composer that shows it. */
  silent(chatId: ChatID): Signal<boolean> {
    let silent = this.#silent.get(chatId)
    if (!silent) this.#silent.set(chatId, (silent = signal(false)))
    return silent
  }

  /** The chat is gone: the edit and the reply it was left with go too. */
  forget(chatId: ChatID): void {
    this.unfinishedEdits.delete(chatId)
    this.leftReplies.delete(chatId)
    this.#onlyHere.delete(chatId)
    // Also what an earlier page left in it, which this one never read.
    if (this.#states?.write(chatId, {})) this.#known.set(chatId, "{}")
  }

  /** Whether some chat's draft, or an edit or reply it was left with, exists only in this window. */
  get unsaved(): boolean {
    for (const chatId of [...this.unfinishedEdits.keys(), ...this.leftReplies.keys()]) if (!this.#states || this.#onlyHere.has(chatId)) return true
    for (const chatId of this.#kept.keys()) if (this.#client.store.hasOverlay(rowKey("draft", chatId))) return true
    return false
  }

  #drop(chatId: ChatID): void {
    const kept = this.#kept.get(chatId)
    if (!kept) return
    this.#kept.delete(chatId)
    this.#client.store.dropOverlay(kept.tx)
  }
}
