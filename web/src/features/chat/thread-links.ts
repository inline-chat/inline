/**
 * `[[` in the composer: link a thread (Mac `ComposeAutocompleteViewModel`,
 * kind `.thread`); `#` and digits links one by its number (`.threadNumber`). The list holds the account's threads, the ones with the
 * latest activity first: six while nothing is typed (the Mac's recents), up
 * to eight that match what is typed. Accepting inserts `[[Title]]` as one
 * thread link (a `thread` entity with the chat's ID), as the Mac does; every
 * client shows it as a link that opens the thread.
 *
 * Direct chats, reply threads, archived and untitled threads are left out
 * (the Mac's list), and so is the chat being written in.
 *
 * The chat lists are asked for at the first `[[`, and kept until `dispose`.
 *
 * Framework-free.
 */

import type { Trigger } from "@inline/composer"
import type { ChatRow, DialogRow, RowKey, SpaceRow } from "@inline/core-protocol"
import { rowKey } from "@inline/core-protocol"
import type { ChatID } from "@inline/ids"
import { signal, type StoreClient, type SubscriptionHandle } from "@inline/reactive"
import type { ComposerSuggestion } from "../composer/autocomplete"

export const RECENT_THREADS = 6
export const MATCHED_THREADS = 8

export type ThreadLinksOptions = {
  readonly client: Pick<StoreClient, "subscribe" | "store">
  /** The chat being written in, unless it is not made yet. */
  readonly chatId?: ChatID
}

const none: readonly ComposerSuggestion[] = []

/** The thread's title as the Mac writes it in a link: its title, or "Untitled". */
export const threadLinkTitle = (chat: Pick<ChatRow, "title">): string => chat.title?.trim() || "Untitled"

/** `[[` and `]` cannot be part of a link's text: they would end it. */
const linkText = (title: string) => `[[${title.replace(/[[\]]/g, "")}]]`

/**
 * The threads to offer for `query`, from `chats` (any order): latest activity
 * first, matching the title case-insensitively (every word of the query, in
 * any order).
 */
export const threadCandidates = (chats: readonly ChatRow[], query: string, exclude?: ChatID): ChatRow[] => {
  const words = query.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const threads = chats.filter((chat) => {
    if (chat.id === exclude || chat.peerUserId !== undefined || chat.parentChatId !== undefined) return false
    // An untitled thread has no name to link by (the Mac leaves them out too).
    if (!chat.title?.trim()) return false
    if (words.length === 0) return true
    const title = threadLinkTitle(chat).toLocaleLowerCase()
    return words.every((word) => title.includes(word))
  })
  threads.sort((a, b) => (b.lastActivityDate ?? 0) - (a.lastActivityDate ?? 0))
  return threads.slice(0, words.length === 0 ? RECENT_THREADS : MATCHED_THREADS)
}

/**
 * The threads for `#` and digits (Mac `.threadNumber`): numbered threads
 * whose number starts with the digits, the exact one first, then the latest
 * activity. Untitled threads count: the number names them.
 */
export const threadNumberCandidates = (chats: readonly ChatRow[], digits: string, exclude?: ChatID): ChatRow[] => {
  const threads = chats.filter(
    (chat) =>
      chat.id !== exclude &&
      chat.peerUserId === undefined &&
      chat.number !== undefined &&
      String(chat.number).startsWith(digits),
  )
  threads.sort((a, b) => {
    const exact = Number(String(b.number) === digits) - Number(String(a.number) === digits)
    return exact !== 0 ? exact : (b.lastActivityDate ?? 0) - (a.lastActivityDate ?? 0)
  })
  return threads.slice(0, MATCHED_THREADS)
}

export class ThreadLinks {
  readonly #options: ThreadLinksOptions
  readonly #handles = signal<readonly SubscriptionHandle[]>([])
  #disposed = false

  constructor(options: ThreadLinksOptions) {
    this.#options = options
  }

  /** The composer's `suggest` for a `thread` trigger. Called inside a computed: it reads signals and never writes one. */
  readonly suggest = (trigger: Trigger): readonly ComposerSuggestion[] => {
    if (trigger.kind !== "thread" && trigger.kind !== "threadNumber") return none
    const handles = this.#handles.get()
    if (handles.length === 0) {
      // Subscribing writes signals; start it after the computed that asked.
      queueMicrotask(() => this.#subscribe())
      return none
    }
    const store = this.#options.client.store
    const chats = new Map<ChatID, ChatRow>()
    for (const handle of handles) {
      for (const key of handle.list.get() as readonly RowKey[]) {
        const dialog = store.rowByKey(key).get() as DialogRow | undefined
        if (dialog?.kind !== "dialog" || dialog.archived === true || chats.has(dialog.chatId)) continue
        const chat = store.rowByKey(rowKey("chat", dialog.chatId)).get() as ChatRow | undefined
        if (chat?.kind === "chat") chats.set(chat.id, chat)
      }
    }
    const byNumber = trigger.kind === "threadNumber"
    const found = byNumber
      ? threadNumberCandidates([...chats.values()], trigger.query, this.#options.chatId)
      : threadCandidates([...chats.values()], trigger.query, this.#options.chatId)
    return found.map((chat) => {
      const title = threadLinkTitle(chat)
      const space = chat.spaceId === undefined ? undefined : (store.rowByKey(rowKey("space", chat.spaceId)).get() as SpaceRow | undefined)
      return {
        id: `thread:${chat.id}`,
        title: byNumber ? `#${chat.number} ${title}` : title,
        subtitle: space?.kind === "space" ? space.name : "Home",
        // The number already starts with "#": only an emoji leads it.
        ...(chat.emoji ? { glyph: chat.emoji } : byNumber ? {} : { glyph: "#" }),
        // `#12` links by number, as the Mac writes it; `[[Title]]` by title.
        item: { kind: "mention", atom: { type: "thread", chatId: chat.id }, label: byNumber ? `#${chat.number}` : linkText(title) },
      }
    })
  }

  #subscribe(): void {
    if (this.#disposed || this.#handles.peek().length > 0) return
    const { client } = this.#options
    this.#handles.set([client.subscribe({ kind: "sidebar", mode: "all" })])
  }

  dispose(): void {
    this.#disposed = true
    for (const handle of this.#handles.peek()) handle.unsubscribe()
  }
}
