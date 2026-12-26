/**
 * Selecting several messages to forward or delete them together (the Mac's
 * Select, `MessageSelectionCoordinator`): Select in a message's menu starts
 * a selection with that message; while it is on, a click on a row adds or
 * removes it (and does nothing else: no link, no media), a Shift-click picks
 * everything from the last picked row to it, Escape or Cancel ends it, and a bar takes the composer's place with Forward and Delete.
 *
 * Rows never update for it: the controller marks the mounted rows
 * (`data-selected`, a tint and an accent edge through the CSSOM, which the
 * content policy allows) and marks rows the list mounts later as they come.
 *
 * Framework-free; `attach` takes the message area's element.
 */

import type { MessageRowId } from "@inline/core-protocol"
import { computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"

export type MessageSelectionOptions = {
  /** Only sent messages, not service rows, can be selected. */
  readonly selectable: (rowId: MessageRowId) => boolean
  /**
   * The rows drawn as one with this one (an album's bubble: `albumOf`). A
   * click toggles them together; otherwise the photos behind a deselected
   * bubble would stay selected, unseen, and Delete would remove them.
   */
  readonly group?: (rowId: MessageRowId) => readonly MessageRowId[] | undefined
  /** The loaded rows in the timeline's order, for a Shift-click (the page holds only the rows near the screen). */
  readonly order?: () => readonly MessageRowId[]
  /** Paint for a selected row (CSS values; tokens are `var(...)`). */
  readonly paint?: { readonly background: string; readonly edge: string }
}

const ROW_SELECTOR = "[data-message-row]"

/** Orders `touchedAt` across panes. */
let touchClock = 0

export class MessageSelection {
  readonly #options: MessageSelectionOptions
  readonly #active = signal(false)
  readonly #selected = signal<ReadonlySet<MessageRowId>>(new Set())
  /** A selection is on (the bar shows instead of the composer). */
  readonly active: ReadSignal<boolean> = this.#active
  /** The selected rows, in the order they were picked. */
  readonly selected: ReadSignal<ReadonlySet<MessageRowId>> = this.#selected
  readonly count: ReadSignal<number> = computed(() => this.#selected.get().size)

  constructor(options: MessageSelectionOptions) {
    this.#options = options
  }

  /** Start a selection with `rowId` selected (Select in its menu). A second Select adds the row. */
  begin(rowId: MessageRowId): void {
    if (!this.#options.selectable(rowId)) return
    const next = new Set(this.#selected.peek())
    next.add(rowId)
    this.#selected.set(next)
    this.#active.set(true)
  }

  /** Add or remove a row. Removing the last one ends the selection, as on the Mac. */
  toggle(rowId: MessageRowId): void {
    if (!this.#active.peek() || !this.#options.selectable(rowId)) return
    const next = new Set(this.#selected.peek())
    const members = this.#options.group?.(rowId) ?? [rowId]
    const on = !next.has(rowId)
    for (const member of members.includes(rowId) ? members : [rowId, ...members]) {
      if (!on) next.delete(member)
      else if (member === rowId || this.#options.selectable(member)) next.add(member)
    }
    this.#selected.set(next)
    if (next.size === 0) this.#active.set(false)
  }

  /** Add every row from the last one picked to this one (a Shift-click). The next one goes on from here. */
  selectTo(rowId: MessageRowId): void {
    if (!this.#active.peek() || !this.#options.selectable(rowId)) return
    const next = new Set(this.#selected.peek())
    const rows = this.#options.order?.() ?? []
    const to = rows.indexOf(rowId)
    const last = rows.indexOf([...next].at(-1)!)
    const from = last < 0 ? to : last
    for (const row of [...rows.slice(Math.min(from, to), Math.max(from, to) + 1), rowId]) {
      for (const member of [row, ...(this.#options.group?.(row) ?? [])]) if (this.#options.selectable(member)) next.add(member)
    }
    // Last, so it is the one picked last.
    next.delete(rowId)
    next.add(rowId)
    this.#selected.set(next)
  }

  #touchedAt = 0

  /** When a pointer, a right click or focus last landed in this pane's messages (a page-wide counter; 0: never). */
  get touchedAt(): number {
    return this.#touchedAt
  }

  /** End the selection. */
  clear(): void {
    this.#selected.set(new Set())
    this.#active.set(false)
  }

  /**
   * Mark rows and take clicks inside `root` while a selection is on. Escape
   * on the page ends it. Returns a function that detaches.
   */
  attach(root: HTMLElement): Dispose {
    const doc = root.ownerDocument
    const paint = this.#options.paint
    // The pane a message menu was just used in (a pointer, a right click, or focus for the keyboard's menu).
    const touched = () => {
      this.#touchedAt = ++touchClock
    }
    const marked = new Set<HTMLElement>()
    const mark = () => {
      const selected = this.#selected.peek()
      const active = this.#active.peek()
      for (const element of root.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
        const on = active && selected.has(element.dataset["messageRow"] as MessageRowId)
        if (on === marked.has(element)) continue
        if (on) {
          marked.add(element)
          element.dataset["selected"] = "true"
          element.setAttribute("aria-selected", "true")
          if (paint) {
            element.style.backgroundColor = paint.background
            element.style.boxShadow = `inset 3px 0 0 ${paint.edge}`
          }
        } else {
          marked.delete(element)
          unmark(element)
        }
      }
      // Rows the list unmounted or reused for another message.
      for (const element of marked) {
        if (!element.isConnected || !(active && selected.has(element.dataset["messageRow"] as MessageRowId))) {
          marked.delete(element)
          unmark(element)
        }
      }
      if (active) root.dataset["selecting"] = "true"
      else delete root.dataset["selecting"]
    }
    const unmark = (element: HTMLElement) => {
      delete element.dataset["selected"]
      element.removeAttribute("aria-selected")
      element.style.backgroundColor = ""
      element.style.boxShadow = ""
    }

    const onClick = (event: MouseEvent) => {
      if (!this.#active.peek() || event.button !== 0) return
      const row = (event.target as Element | null)?.closest?.(ROW_SELECTOR) as HTMLElement | null
      if (!row || !root.contains(row)) return
      event.preventDefault()
      event.stopPropagation()
      const rowId = row.dataset["messageRow"] as MessageRowId
      if (event.shiftKey) this.selectTo(rowId)
      else this.toggle(rowId)
    }
    // A press with Shift would select the text between, too.
    const onPress = (event: MouseEvent) => {
      if (this.#active.peek() && event.shiftKey) event.preventDefault()
    }
    const onKey = (event: KeyboardEvent) => {
      if (!this.#active.peek() || event.key !== "Escape" || event.defaultPrevented) return
      // Escape in the Forward picker or the confirmation closes that, not the selection.
      if ((event.target as Element | null)?.closest?.("dialog, [popover], [data-ui-layer]")) return
      // Only this pane's selection (another pane may show the same chat).
      const pane = root.parentElement ?? root
      const active = doc.activeElement
      if (active && active !== doc.body && !pane.contains(active)) return
      event.preventDefault()
      event.stopPropagation()
      this.clear()
    }
    // New rows (scrolling, history loading) are marked as they mount; only while selecting.
    const observer = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(() => mark())
    const stop = effect(() => {
      const active = this.#active.get()
      this.#selected.get()
      untracked(() => {
        mark()
        if (active) observer?.observe(root, { childList: true, subtree: true })
        else observer?.disconnect()
      })
    })
    root.addEventListener("click", onClick, true)
    root.addEventListener("mousedown", onPress, true)
    root.addEventListener("pointerdown", touched, true)
    root.addEventListener("contextmenu", touched, true)
    root.addEventListener("focusin", touched, true)
    doc.addEventListener("keydown", onKey)
    return () => {
      stop()
      observer?.disconnect()
      root.removeEventListener("click", onClick, true)
      root.removeEventListener("mousedown", onPress, true)
      root.removeEventListener("pointerdown", touched, true)
      root.removeEventListener("contextmenu", touched, true)
      root.removeEventListener("focusin", touched, true)
      doc.removeEventListener("keydown", onKey)
      for (const element of marked) unmark(element)
      marked.clear()
      delete root.dataset["selecting"]
    }
  }
}
