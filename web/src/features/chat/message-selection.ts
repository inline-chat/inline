/**
 * Selecting several messages to forward or delete them together (the Mac's
 * Select, `MessageSelectionCoordinator`): Select in a message's menu starts
 * a selection with that message; while it is on, a click on a row adds or
 * removes it (and does nothing else: no link, no media), a Shift-click selects
 * from the last clicked row to it, Escape or Cancel ends it, and a bar takes
 * the composer's place with Forward and Delete. Its keys are the Mac's:
 * Cmd/Ctrl+A selects what is loaded, Cmd/Ctrl+C copies, Return forwards and
 * Delete asks.
 *
 * Rows never update for it: the controller marks the mounted rows
 * (`data-selected`, a tint and an accent edge through the CSSOM, which the
 * content policy allows) and marks rows the list mounts later as they come.
 *
 * Framework-free; `attach` takes the message area's element.
 */

import type { MessageRowId } from "@inline/core-protocol"
import { compareInlineIds, type MessageID } from "@inline/ids"
import { computed, effect, signal, untracked, type Dispose, type ReadSignal } from "@inline/reactive"

/** The loaded part of a chat, for telling a deleted message from one that is only not loaded. */
export type LoadedRange = { readonly messageIds: readonly MessageID[]; readonly hasOlder: boolean; readonly hasNewer: boolean }

/** Whether a message that is not in the loaded range belongs in it: then it was deleted. Farther up or down it is only not loaded. */
export const isDeleted = (messageId: MessageID, loaded: LoadedRange): boolean => {
  const { messageIds, hasOlder, hasNewer } = loaded
  return (
    !messageIds.includes(messageId) &&
    (!hasOlder || messageIds.some((id) => compareInlineIds(id, messageId) < 0)) &&
    (!hasNewer || messageIds.some((id) => compareInlineIds(id, messageId) > 0))
  )
}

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
  /** What the keys do with the selection. */
  readonly onKey?: Readonly<Record<"copy" | "forward" | "delete", () => void>>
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
  /** Where a Shift-click's range starts. */
  #anchor: MessageRowId | undefined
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
    this.#anchor = rowId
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
    // Picked: the next range starts here. Taken back: from the last row still picked, if it was the start.
    if (on) this.#anchor = rowId
    else if (this.#anchor === undefined || !next.has(this.#anchor)) this.#anchor = [...next].at(-1)
    this.#selected.set(next)
    if (next.size === 0) this.#active.set(false)
  }

  /**
   * Select from the anchor (the row Select or a plain click last picked) to this one (a Shift-click), and only that, as
   * on the Mac: a Shift-click back shortens the range.
   */
  selectTo(rowId: MessageRowId): void {
    if (!this.#active.peek() || !this.#options.selectable(rowId)) return
    const rows = this.#options.order?.() ?? []
    const to = rows.indexOf(rowId)
    const from = this.#anchor === undefined ? -1 : rows.indexOf(this.#anchor)
    if (from < 0 || to < 0) {
      // The anchor is no longer loaded: nothing says what lies between, so this row alone joins and is the next anchor.
      this.#anchor = rowId
      this.#selected.set(new Set([...this.#selected.peek(), ...this.#members(rowId)]))
      return
    }
    this.#selected.set(new Set([...rows.slice(Math.min(from, to), Math.max(from, to) + 1), rowId].flatMap((row) => this.#members(row))))
  }

  /** The row and those drawn as one with it, as far as they can be selected. */
  #members(rowId: MessageRowId): MessageRowId[] {
    return [rowId, ...(this.#options.group?.(rowId) ?? [])].filter((member) => this.#options.selectable(member))
  }

  #touchedAt = 0

  /** When a pointer, a right click or focus last landed in this pane's messages (a page-wide counter; 0: never). */
  get touchedAt(): number {
    return this.#touchedAt
  }

  /** Take out rows that are gone (deleted, by anyone). With none left the selection ends: the composer comes back. */
  drop(rowIds: readonly MessageRowId[]): void {
    const next = new Set(this.#selected.peek())
    if (!rowIds.map((rowId) => next.delete(rowId)).includes(true)) return
    this.#selected.set(next)
    if (next.size === 0) this.#active.set(false)
  }

  /** Every loaded message that can be selected. */
  selectAll(): void {
    const rows = (this.#options.order?.() ?? []).filter((row) => this.#options.selectable(row))
    if (this.#active.peek() && rows.length > 0) this.#selected.set(new Set([...this.#selected.peek(), ...rows]))
  }

  /** What a key does while selecting, or undefined when it is not the selection's. */
  #keyed(event: KeyboardEvent): (() => void) | undefined {
    const { onKey } = this.#options
    const key = event.key.toLowerCase()
    if (event.altKey || event.shiftKey || event.isComposing) return undefined
    if (event.metaKey !== event.ctrlKey) {
      if (key === "a") return () => this.selectAll()
      // Words selected on the page are copied by the browser.
      const text = (event.view?.getSelection() ?? undefined)?.isCollapsed === false
      return key === "c" && !text ? onKey?.copy : undefined
    }
    if (event.metaKey) return undefined
    if (key === "delete" || key === "backspace") return onKey?.delete
    // On a button Return presses it.
    const pressed = (event.target as Element | null)?.closest?.("button, a, summary, [role=button], [role=link]")
    return key === "enter" && !pressed ? onKey?.forward : undefined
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
            element.style.setProperty("--row-fill", paint.background)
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
      element.style.removeProperty("--row-fill")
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
    /** A key meant for this selection: not for the Forward picker, the confirmation or a field, nor for another pane. */
    const isOurs = (event: KeyboardEvent) => {
      if (!this.#active.peek() || event.defaultPrevented) return false
      if ((event.target as Element | null)?.closest?.("dialog, [popover], [data-ui-layer]")) return false
      const pane = root.parentElement ?? root
      const active = doc.activeElement
      return !active || active === doc.body || pane.contains(active)
    }
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !isOurs(event)) return
      event.preventDefault()
      event.stopPropagation()
      this.clear()
    }
    // Before the commands of the message in focus, which have some of these keys too.
    const onKey = (event: KeyboardEvent) => {
      if (!isOurs(event) || (event.target as Element | null)?.closest?.("input, textarea, [contenteditable=true]")) return
      const run = this.#keyed(event)
      if (!run) return
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) run()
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
    doc.addEventListener("keydown", onEscape)
    doc.addEventListener("keydown", onKey, true)
    return () => {
      stop()
      observer?.disconnect()
      root.removeEventListener("click", onClick, true)
      root.removeEventListener("mousedown", onPress, true)
      root.removeEventListener("pointerdown", touched, true)
      root.removeEventListener("contextmenu", touched, true)
      root.removeEventListener("focusin", touched, true)
      doc.removeEventListener("keydown", onEscape)
      doc.removeEventListener("keydown", onKey, true)
      for (const element of marked) unmark(element)
      marked.clear()
      delete root.dataset["selecting"]
    }
  }
}
