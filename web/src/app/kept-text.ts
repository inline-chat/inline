/**
 * Text kept in `localStorage` when the page goes away before the core has
 * taken it: a message sent or a draft typed while the app was still starting.
 * The next start sends it again (`resumeText`) and forgets each item once the
 * core has answered for it.
 *
 * Apart from the boot snapshot, which another build discards. Like it, this
 * is message text in plain form: one account's at a time, erased with the
 * account (`docs/security.md`).
 */

import type { UserID } from "@inline/ids"
import { resumeText, supersedes, untakenText, type AccountSession, type KeptText, type UntakenText } from "@inline/view/features"
import type { SnapshotStorage } from "./boot-snapshot"

export const KEPT_TEXT_KEY = "inline:kept-text"
const VERSION = 1

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

const isItem = (value: unknown): value is KeptText =>
  isRecord(value) &&
  typeof value.chatId === "string" &&
  typeof value.text === "string" &&
  (value.entities === undefined || Array.isArray(value.entities)) &&
  (value.kind === "saveDraft"
    ? Number.isSafeInteger(value.revision) && (value.unseen === undefined || (isRecord(value.unseen) && typeof value.unseen.from === "string"))
    : value.kind === "sendText" && typeof value.clientKey === "string")

/** Nothing here throws: storage that is missing, full or blocked keeps nothing. */
export const eraseKeptText = (storage: SnapshotStorage | undefined): void => {
  try {
    storage?.removeItem(KEPT_TEXT_KEY)
  } catch {
    // Unavailable storage holds nothing to erase.
  }
}

/** What is kept for this account. Another account's, or anything unreadable, is removed. */
export const readKeptText = (storage: SnapshotStorage | undefined, userId: UserID): readonly KeptText[] => {
  try {
    const text = storage?.getItem(KEPT_TEXT_KEY)
    if (!text) return []
    const value: unknown = JSON.parse(text)
    if (isRecord(value) && value.version === VERSION && value.user === userId && Array.isArray(value.items)) {
      return value.items.filter(isItem)
    }
  } catch {
    // Damaged: removed below.
  }
  eraseKeptText(storage)
  return []
}

const write = (storage: SnapshotStorage, userId: UserID, items: readonly KeptText[]): void => {
  if (items.length === 0) return eraseKeptText(storage)
  try {
    storage.setItem(KEPT_TEXT_KEY, JSON.stringify({ version: VERSION, user: userId, items }))
  } catch {
    // Full: what was kept before stays.
  }
}

/** Whether `kept` has nothing to add to `item`: the same send, an older draft, or the draft it sent. */
const covers = (item: KeptText, kept: KeptText): boolean =>
  item.kind === "sendText" && kept.kind === "sendText" ? item.clientKey === kept.clientKey : supersedes(item, kept)

/** Keeps a session's text while its core cannot take it yet. */
export class KeptTextStore {
  constructor(
    private readonly session: Pick<AccountSession, "userId" | "client" | "drafts" | "coreResource">,
    private readonly storage: SnapshotStorage | undefined,
  ) {}

  /** Send what an earlier page kept. Call before any chat opens, so its draft is there for the first frame. */
  resume(): number {
    const items = readKeptText(this.storage, this.session.userId)
    this.#forgetOnceTaken(resumeText(this.session, items))
    return items.length
  }

  /**
   * The page may be going away: keep what the core has not taken. A core that
   * is running has every command already, and finishes them as it closes.
   */
  keep(): void {
    const phase = this.session.coreResource.peek()?.phase
    if (!this.storage || phase === "ready" || phase === "signedOut") return
    const untaken = untakenText(this.session.client)
    if (untaken.length === 0) return
    // Another tab may have kept its own.
    const others = readKeptText(this.storage, this.session.userId).filter((kept) => !untaken.some(({ item }) => covers(item, kept)))
    write(this.storage, this.session.userId, [...others, ...untaken.map(({ item }) => item)])
    this.#forgetOnceTaken(untaken)
  }

  /** The page may stay after all, so an item goes as soon as the core has answered for it. */
  #forgetOnceTaken(items: readonly UntakenText[]): void {
    const { storage, session } = this
    if (!storage) return
    for (const { tx, item } of items) {
      void session.client.store.waitFor(tx).then(
        () => {
          const kept = readKeptText(storage, session.userId)
          if (kept.length > 0) write(storage, session.userId, kept.filter((other) => !covers(item, other)))
        },
        () => {},
      )
    }
  }
}
