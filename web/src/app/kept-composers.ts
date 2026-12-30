/**
 * What composers hold besides their drafts, kept in `localStorage` so it is
 * there after a reload, as on the Mac: an unfinished edit, the message being
 * replied to and "Send as Silent" of each chat (`DraftSaves`), and what was
 * written and picked on New Thread.
 *
 * Message text in plain form, like the kept text beside it: one account's at
 * a time, erased with the account.
 */

import type { ChatID, MessageID, UserID } from "@inline/ids"
import type { ComposerState, ComposerStates, UnfinishedEdit } from "@inline/view/features"
import type { KeptNewThread } from "../features/new-thread/new-thread"
import type { SnapshotStorage } from "./boot-snapshot"

export const KEPT_COMPOSERS_KEY = "inline:composers"
const VERSION = 1

type Kept = {
  readonly chats: Record<string, unknown>
  readonly newThread?: unknown
  /** The last thread made in a space was open to everyone in it. */
  readonly newThreadPublic?: boolean
  /** New threads are sent silently. */
  readonly newThreadSilent?: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

const isEdit = (value: unknown): value is UnfinishedEdit =>
  isRecord(value) &&
  typeof value.messageId === "string" &&
  typeof value.text === "string" &&
  Array.isArray(value.entities) &&
  (value.mayBeEmpty === undefined || typeof value.mayBeEmpty === "boolean")

const isNewThread = (value: unknown): value is KeptNewThread =>
  isRecord(value) &&
  typeof value.text === "string" &&
  (value.entities === undefined || Array.isArray(value.entities)) &&
  (value.where === undefined || typeof value.where === "string") &&
  (value.whereName === undefined || typeof value.whereName === "string") &&
  Array.isArray(value.people) &&
  value.people.every((person) => isRecord(person) && typeof person.userId === "string" && typeof person.name === "string" && isRecord(person.avatar))

/** Nothing here throws: storage that is missing, full or blocked keeps nothing. */
export const eraseKeptComposers = (storage: SnapshotStorage | undefined): void => {
  try {
    storage?.removeItem(KEPT_COMPOSERS_KEY)
  } catch {
    // Unavailable storage holds nothing to erase.
  }
}

/** One account's. Read and written whole each time: other tabs share it. */
export class KeptComposers implements ComposerStates {
  #ended = false

  constructor(
    private readonly storage: SnapshotStorage | undefined,
    private readonly userId: UserID,
  ) {}

  read(chatId: ChatID): ComposerState {
    const state = this.#read().chats[chatId]
    if (!isRecord(state)) return {}
    return {
      ...(isEdit(state.edit) ? { edit: state.edit } : {}),
      ...(typeof state.reply === "string" ? { reply: state.reply as MessageID } : {}),
      ...(state.silent === true ? { silent: true } : {}),
    }
  }

  write(chatId: ChatID, state: ComposerState): boolean {
    const kept = this.#read()
    const { [chatId]: _, ...others } = kept.chats
    return this.#write({ ...kept, chats: Object.keys(state).length > 0 ? { ...others, [chatId]: state } : others })
  }

  readNewThread(): KeptNewThread | undefined {
    const { newThread } = this.#read()
    return isNewThread(newThread) ? newThread : undefined
  }

  writeNewThread(newThread: KeptNewThread | undefined): boolean {
    return this.#write({ ...this.#read(), newThread })
  }

  readNewThreadPublic(): boolean {
    return this.#read().newThreadPublic === true
  }

  writeNewThreadPublic(on: boolean): void {
    this.#write({ ...this.#read(), newThreadPublic: on })
  }

  readNewThreadSilent(): boolean {
    return this.#read().newThreadSilent === true
  }

  writeNewThreadSilent(on: boolean): void {
    this.#write({ ...this.#read(), newThreadSilent: on })
  }

  /** The account ended here: what is kept goes, and a composer closing after this writes nothing back. */
  erase(): void {
    this.#ended = true
    eraseKeptComposers(this.storage)
  }

  /** Another account's, or anything unreadable, is removed. */
  #read(): Kept {
    if (this.#ended) return { chats: {} }
    try {
      const text = this.storage?.getItem(KEPT_COMPOSERS_KEY)
      if (!text) return { chats: {} }
      const value: unknown = JSON.parse(text)
      if (isRecord(value) && value.version === VERSION && value.user === this.userId && isRecord(value.chats)) {
        return {
          chats: value.chats,
          newThread: value.newThread,
          newThreadPublic: value.newThreadPublic === true,
          newThreadSilent: value.newThreadSilent === true,
        }
      }
    } catch {
      // Damaged: removed below.
    }
    eraseKeptComposers(this.storage)
    return { chats: {} }
  }

  #write({ chats, newThread, newThreadPublic, newThreadSilent }: Kept): boolean {
    if (this.#ended || !this.storage) return false
    try {
      if (Object.keys(chats).length === 0 && newThread === undefined && !newThreadPublic && !newThreadSilent) this.storage.removeItem(KEPT_COMPOSERS_KEY)
      else {
        const kept = {
          version: VERSION,
          user: this.userId,
          chats,
          newThread,
          ...(newThreadPublic ? { newThreadPublic } : {}),
          ...(newThreadSilent ? { newThreadSilent } : {}),
        }
        this.storage.setItem(KEPT_COMPOSERS_KEY, JSON.stringify(kept))
      }
      return true
    } catch {
      // Full: what was kept before stays.
      return false
    }
  }
}

