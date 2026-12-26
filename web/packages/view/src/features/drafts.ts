/**
 * A session's composer drafts on their way to the core.
 *
 * A draft is safe once its save commits. One a page closed over before the
 * core took it is saved again at the next start (`restore`). One the core refuses (a full disk)
 * is kept as the UI store's own row: the chat still opens with it and the
 * sidebar still shows it in this window, until a later save or send for the
 * chat commits. It goes with the window, so it counts as unsaved work.
 *
 * What a chat's composer was left with besides its draft is here too, in
 * memory for the session: an unfinished edit, the reply target, and "Send as
 * Silent" (the Mac keeps them in `ChatState`).
 */

import { rowKey, type DraftRow, type Entity, type TxId, type UnseenDraft } from "@inline/core-protocol"
import type { ChatID, MessageID } from "@inline/ids"
import { signal, type Signal, type StoreClient } from "@inline/reactive"

/** An edit a chat was left with: which message, and its text as typed so far. */
export type UnfinishedEdit = { readonly messageId: MessageID; readonly text: string; readonly entities: readonly Entity[] }

export class DraftSaves {
  readonly #client: StoreClient
  /**
   * Edits left by going to another chat, for the composer that shows the chat
   * next (the Mac keeps them with the chat's state). In memory only.
   */
  readonly unfinishedEdits = new Map<ChatID, UnfinishedEdit>()
  /** The messages being replied to in chats left by going to another, for the same composer. In memory only. */
  readonly leftReplies = new Map<ChatID, MessageID>()
  readonly #silent = new Map<ChatID, Signal<boolean>>()
  /** The refused draft shown for a chat. The store drops its row by itself when the core sends one. */
  readonly #kept = new Map<ChatID, { readonly tx: TxId; readonly revision: number }>()

  constructor(client: StoreClient) {
    this.#client = client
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
  }

  /** Whether some chat's draft, or an edit or reply it was left with, exists only in this window. */
  get unsaved(): boolean {
    if (this.unfinishedEdits.size > 0 || this.leftReplies.size > 0) return true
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
