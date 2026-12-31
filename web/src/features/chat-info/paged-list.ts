/** What chat info's paged lists have in common: the words under the last row, and asking for more as it comes near. */

import { effect, signal, untracked, type ReadSignal } from "@inline/reactive"
import type { Part } from "@inline/ui"

export type ListFooter =
  | { readonly kind: "pending" }
  | { readonly kind: "loading"; readonly empty: boolean }
  | { readonly kind: "more" }
  | { readonly kind: "failed" }
  | { readonly kind: "end" }
  | { readonly kind: "empty"; readonly text: string }

/** The state of a list the server pages (`ChatMediaResource`, `RelatedThreadsResource`); undefined until the core answered. */
export type PagedState = { readonly loading: boolean; readonly hasMore: boolean; readonly fetched: boolean; readonly failed?: boolean }

/** `emptyText` is said only once the server answered. */
export const listFooter = (state: PagedState | undefined, empty: boolean, emptyText: string): ListFooter => {
  if (!state) return empty ? { kind: "pending" } : { kind: "loading", empty }
  if (state.failed && !state.loading) return empty && state.fetched ? { kind: "empty", text: emptyText } : { kind: "failed" }
  if (state.loading) return { kind: "loading", empty }
  if (state.hasMore) return empty && !state.fetched ? { kind: "loading", empty } : { kind: "more" }
  return empty ? { kind: "empty", text: emptyText } : { kind: "end" }
}

/** An element after the last row: within a screen of the viewport it asks for the next page, and again while it stays near. */
export const createSentinel = (footer: ReadSignal<ListFooter>, loadMore: () => void): { readonly part: Part; dispose(): void } => {
  const near = signal(false)
  const dispose = effect(() => {
    if (!near.get() || footer.get().kind !== "more") return
    untracked(loadMore)
  })
  const part: Part = {
    attach: (element) => {
      const Observer = element.ownerDocument.defaultView?.IntersectionObserver
      if (!Observer) return () => {}
      const observer = new Observer(
        (entries) => {
          const entry = entries[entries.length - 1]
          if (entry) near.set(entry.isIntersecting)
        },
        { rootMargin: "100% 0px" },
      )
      observer.observe(element)
      return () => {
        observer.disconnect()
        near.set(false)
      }
    },
  }
  return { part, dispose }
}
