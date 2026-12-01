/**
 * `ThreadLinks` loaded at the first `[[` or `#` and digits, so the chat's
 * first frame does not carry it. Until it is here the list is empty; it
 * fills in as soon as it loads (the composer's suggestions are a computed
 * that reads `loaded`).
 *
 * Framework-free.
 */

import type { Trigger } from "@inline/composer"
import { signal } from "@inline/reactive"
import type { ComposerSuggestion } from "../composer/autocomplete"
import type { ThreadLinks, ThreadLinksOptions } from "./thread-links"

const none: readonly ComposerSuggestion[] = []

export class LazyThreadLinks {
  readonly #options: ThreadLinksOptions
  readonly #loaded = signal<ThreadLinks | undefined>(undefined)
  #loading = false
  #disposed = false

  constructor(options: ThreadLinksOptions) {
    this.#options = options
  }

  /** The composer's `suggest` for `thread` and `threadNumber` triggers. Reads signals, never writes one. */
  readonly suggest = (trigger: Trigger): readonly ComposerSuggestion[] => {
    if (trigger.kind !== "thread" && trigger.kind !== "threadNumber") return none
    const links = this.#loaded.get()
    if (links) return links.suggest(trigger)
    // Loading writes a signal; start it after the computed that asked.
    if (!this.#loading) {
      this.#loading = true
      queueMicrotask(() => void this.#load())
    }
    return none
  }

  async #load(): Promise<void> {
    try {
      const { ThreadLinks } = await import("./thread-links")
      if (this.#disposed) return
      this.#loaded.set(new ThreadLinks(this.#options))
    } catch {
      // A failed chunk load: the next trigger tries again.
      this.#loading = false
    }
  }

  dispose(): void {
    this.#disposed = true
    this.#loaded.peek()?.dispose()
  }
}
