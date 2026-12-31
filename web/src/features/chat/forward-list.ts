/**
 * The Forward dialog's list: its filter and the chat Return would send to,
 * which is always the one drawn as chosen.
 */

import type { ChatID } from "@inline/ids"
import { computed, effect, signal, type Dispose, type ReadSignal } from "@inline/reactive"
import type { ChatCandidate } from "@inline/view/quick-search"

/** More rows than anyone scrolls through: typing finds the rest. */
const LIMIT = 50

/** "Parent › Title" for a thread inside another, as in the Mac's Forward menu: threads of one chat often have like names. */
export const forwardTitle = (chat: ChatCandidate): string =>
  chat.parentChatId !== undefined && chat.subtitle ? `${chat.subtitle} › ${chat.title}` : chat.title

const none: readonly ChatCandidate[] = []

export class ForwardList {
  readonly query: ReadSignal<string>
  readonly shown: ReadSignal<readonly ChatCandidate[]>
  /** The chat Return forwards to. */
  readonly chosen: ReadSignal<ChatCandidate | undefined>
  readonly #query = signal("")
  readonly #chosenId = signal<ChatID | undefined>(undefined)
  readonly #stop: Dispose

  constructor(chats: ReadSignal<readonly ChatCandidate[] | undefined>, targets: ReadSignal<readonly { readonly chatId: ChatID }[] | undefined>) {
    this.query = this.#query
    this.shown = computed(() => {
      // The closed dialog keeps no chat's row up to date.
      const source = targets.get()?.[0]?.chatId
      if (source === undefined) return none
      const needle = this.#query.get().trim().toLowerCase()
      const found = (chats.get() ?? []).filter((chat) => !chat.archived && (needle === "" || forwardTitle(chat).toLowerCase().includes(needle)))
      // The chat they are in is the last one anyone means: Return would repeat them there. Typed, it is found as any other.
      const from = needle === "" ? found.find((chat) => chat.chatId === source) : undefined
      return (from ? [...found.filter((chat) => chat !== from), from] : found).slice(0, LIMIT)
    })
    this.chosen = computed(() => {
      const shown = this.shown.get()
      const id = this.#chosenId.get()
      return shown.find((chat) => chat.chatId === id) ?? shown[0]
    })
    // Every opening starts with the whole list.
    this.#stop = effect(() => {
      if (targets.get()) this.setQuery("")
    })
  }

  setQuery(query: string): void {
    this.#query.set(query)
    // Held by its ID: a chat that gets a message meanwhile moves up, and must not become the choice.
    this.#chosenId.set(this.shown.peek()[0]?.chatId)
  }

  choose(chatId: ChatID): void {
    this.#chosenId.set(chatId)
  }

  /** One row down or up, stopping at the ends. */
  move(step: 1 | -1): void {
    const shown = this.shown.peek()
    const chosen = this.chosen.peek()
    const next = chosen && shown[shown.indexOf(chosen) + step]
    if (next) this.#chosenId.set(next.chatId)
  }

  dispose(): void {
    this.#stop()
  }
}
