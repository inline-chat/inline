/**
 * The sidebar's imperative handle, for commands that act on the region from
 * outside ("focus sidebar", reveal the selected chat). The shell creates one
 * with `new SidebarHandle()`, passes it to `SidebarView` as `handle`, and
 * calls it from the session's `attachView({ focusRegion })` hook. Calls before
 * the view mounts, or after it unmounts, do nothing and return false.
 */

import type { RowKey } from "@inline/core-protocol"

export type SidebarHandleTarget = {
  focus(quiet?: boolean): boolean
  revealSelected(): boolean
  /** Plain data about the list (window, focus, unread below), for labs and tests. */
  snapshot(): SidebarSnapshot
}

export type SidebarSnapshot = {
  readonly count: number
  readonly status: "loading" | "failed" | "empty" | "list"
  readonly range: { readonly first: number; readonly last: number }
  readonly rendered: number
  readonly currentKey: string | undefined
  readonly selectedKey: string | undefined
  readonly hasFocus: boolean
  readonly unreadBelow: { readonly count: number; readonly target?: number }
  readonly contextKey: string | undefined
  readonly typeahead: string
  /** Recycled row elements, including empty spares. */
  readonly slots: number
}

/** Where the list was when its view went (Settings, a chat on a phone): the next view is there again. */
export type SidebarPlace = { readonly scrollTop: number; readonly selected: RowKey | undefined }

export class SidebarHandle {
  place: SidebarPlace | undefined
  #target: SidebarHandleTarget | undefined

  /** Move keyboard focus into the list: the selected chat, else the last focused or the first row. `quiet`: without its ring. */
  focus(quiet?: boolean): boolean {
    return this.#target?.focus(quiet) ?? false
  }

  /** Scroll the selected chat into view. */
  revealSelected(): boolean {
    return this.#target?.revealSelected() ?? false
  }

  snapshot(): SidebarSnapshot | undefined {
    return this.#target?.snapshot()
  }

  get attached(): boolean {
    return this.#target !== undefined
  }

  /** Called by the view's controller. Returns the unbind function. */
  bind(target: SidebarHandleTarget): () => void {
    this.#target = target
    return () => {
      if (this.#target === target) this.#target = undefined
    }
  }
}
