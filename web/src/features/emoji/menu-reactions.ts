/**
 * The quick reactions at the top of a message's menu: the reaction picker's
 * row (`quickRow`), and "+" for the rest. Framework-free; `MenuReactions.tsx`
 * draws it.
 *
 * It lies in the menu, so it follows the menu's keys: Up from the first item
 * comes here (`focus`), Left, Right, Home and End move, Return or Space
 * chooses, and every other key is the menu's (Down goes to its first item).
 */

import { computed, signal, type Dispose, type ReadSignal } from "@inline/reactive"
import { directionOf } from "@inline/ui"
import { quickRowFrom, type QuickReaction } from "./quick"
import type { ReactionPickerTarget } from "./reaction-picker"
import type { EmojiServices } from "./services"

export type MenuReactionsOptions<Id> = {
  readonly services: EmojiServices
  /** What the row needs of the message. */
  readonly describe: (id: Id) => ReactionPickerTarget
  /** Add the reaction, or take it off when it is the viewer's. */
  readonly choose: (id: Id, emoji: string) => void
  /** Open the full picker. */
  readonly more: (id: Id) => void
}

export class MenuReactions<Id> {
  readonly #options: MenuReactionsOptions<Id>
  readonly #close: () => void
  /** What the row was made from: it holds while the menu is open. */
  readonly #made = signal<{ readonly id: Id; readonly counts: ReadonlyMap<string, number>; readonly text: string | null; readonly mine: ReadonlySet<string> } | undefined>(
    undefined,
  )
  readonly items: ReadSignal<readonly QuickReaction[]>
  #element: HTMLElement | null = null

  /** `close` closes the menu; it runs before a choice acts, so focus is back where it was. */
  constructor(options: MenuReactionsOptions<Id>, close: () => void) {
    this.#options = options
    this.#close = close
    this.items = computed(() => {
      const made = this.#made.get()
      if (!made) return []
      const { support } = options.services
      return quickRowFrom(options.services, { counts: made.counts, messageText: made.text, mine: made.mine, supported: (emoji) => support.check(emoji) })
    })
  }

  /** The menu opens for this message. */
  prepare(id: Id): void {
    const { messageText, mine } = this.#options.describe(id)
    this.#made.set({ id, counts: this.#options.services.usage.reactionCounts(), text: messageText ?? null, mine: new Set(mine ?? []) })
    // The tones, and the full picker behind "+".
    void this.#options.services.warm().catch(() => undefined)
  }

  choose(emoji: string): void {
    const made = this.#made.peek()
    if (!made) return
    this.#close()
    if (!made.mine.has(emoji)) this.#options.services.usage.recordReaction(emoji)
    this.#options.choose(made.id, emoji)
  }

  more(): void {
    const made = this.#made.peek()
    if (!made) return
    this.#close()
    this.#options.more(made.id)
  }

  /** Focus the first one. False when none is drawn. */
  focus(): boolean {
    return this.#focus(0)
  }

  #buttons(): HTMLElement[] {
    return Array.from(this.#element?.querySelectorAll<HTMLElement>("button") ?? [])
  }

  #focus(index: number): boolean {
    const button = this.#buttons().at(index)
    button?.focus()
    return button !== undefined
  }

  /** Returns true for a key that is the row's. */
  handleKey(key: string, button: Element): boolean {
    const buttons = this.#buttons()
    const index = buttons.indexOf(button as HTMLElement)
    const step = directionOf(this.#element) === "rtl" ? -1 : 1
    const moveTo = (next: number) => this.#focus(Math.max(0, Math.min(buttons.length - 1, next)))
    switch (key) {
      case "ArrowRight":
        return moveTo(index + step)
      case "ArrowLeft":
        return moveTo(index - step)
      case "Home":
        return moveTo(0)
      case "End":
        return moveTo(buttons.length - 1)
      // Nothing is above.
      case "ArrowUp":
        return true
      case "Enter":
      case " ":
        buttons[index]?.click()
        return true
      default:
        return false
    }
  }

  /** The row's element. */
  readonly row = {
    attach: (element: HTMLElement): Dispose => {
      this.#element = element
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.ctrlKey || event.metaKey || event.altKey || !(event.target instanceof Element)) return
        const button = event.target.closest("button")
        if (!button || !this.handleKey(event.key, button)) return
        event.preventDefault()
        event.stopPropagation()
      }
      element.addEventListener("keydown", onKeyDown)
      return () => {
        element.removeEventListener("keydown", onKeyDown)
        if (this.#element === element) this.#element = null
      }
    },
  }
}
