/**
 * Moving between messages with the keyboard. With focus in the message list,
 * Up and Down go from one message to the next (day and unread rows are
 * passed over), Enter opens the message's menu, and Tab goes on into what the
 * message holds: links, reactions, its quick actions. Down on the newest
 * message goes to the composer, as Escape does.
 *
 * For Tab the list is one stop, and the message the keys are on another: it
 * never goes through what every other message holds. After the last control of
 * a message it leaves the list.
 *
 * - The first press takes a message that is on screen: the last one for Up,
 *   the first for Down.
 * - A message taller than the list scrolls, the browser's own way, until its
 *   end shows; then the keys go on.
 * - Where no next message is loaded the key scrolls, which asks for more.
 * - End scrolls, or goes to the newest message when the list does not hold
 *   it: the browser would stop at the end of what is loaded.
 * - A click never focuses a message: a press gives the row's tab stop up,
 *   and its focus to the list.
 * - A focused message that is deleted hands focus to the next one; one the
 *   list let go of (it keeps a bounded window) hands it to the list.
 *
 * Rows do not update for any of it: the row that has the tab stop gets
 * `tabindex`, and its spoken name while it has focus. The scrolling is the
 * timeline controller's (`showRow`). Framework-free; loaded with the content
 * chunk.
 */

import type { MessageRowId } from "@inline/core-protocol"
import type { Dispose } from "@inline/reactive"
import { MESSAGE_ROW_ATTRIBUTE } from "../message/actions"
import { CONTENT_ATTRIBUTE, type TimelineSurface } from "../timeline/surface"

type Travel = "up" | "down"

export type MessageKeysOptions = {
  readonly surface: Pick<TimelineSurface, "focus" | "insets" | "newerEdge"> & {
    readonly controller: Pick<TimelineSurface["controller"], "showRow" | "jumpToLatest">
  }
  /** The message in words, for a screen reader. */
  readonly labelFor: (rowId: MessageRowId) => string | undefined
  /** Open the message's menu, as from the keyboard. */
  readonly openMenu: (rowId: MessageRowId) => void
  /** While messages are being selected, pick this one or put it back; false when they are not. */
  readonly toggleSelected: (rowId: MessageRowId) => boolean
  readonly focusComposer: () => void
}

const ROW = `[${MESSAGE_ROW_ATTRIBUTE}]`
const KEY_ATTRIBUTE = "data-timeline-key"
const ITEM = `[${KEY_ATTRIBUTE}]`

/** Fields, and controls that use the arrow keys themselves (a voice message's position). */
const USES_ARROWS =
  'input, textarea, select, audio, video, [contenteditable]:not([contenteditable="false"]), [role="slider"], [role="listbox"], [role="menu"], [role="radiogroup"], [role="tablist"]'

/** A dialog or menu over the list: focus comes back to the list when it closes. */
const LAYER = "dialog, [popover], [data-ui-layer]"

/** What Tab could stop at inside a message. */
const TAB_STOPS = "a[href], button, input, textarea, select, summary, audio, video, [tabindex]"

const tabStopsOf = (row: HTMLElement): HTMLElement[] =>
  [...row.querySelectorAll<HTMLElement>(TAB_STOPS)].filter(
    (element) => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled && element.getClientRects().length > 0,
  )

const rowIdOf = (row: Element): MessageRowId => row.getAttribute(MESSAGE_ROW_ATTRIBUTE) as MessageRowId

const siblingOf = (item: Element | CharacterData, travel: Travel): Element | null =>
  travel === "up" ? item.previousElementSibling : item.nextElementSibling

/** The nearest message from this item on, or null at the end of what is rendered. */
const messageFrom = (item: Element | null, travel: Travel): HTMLElement | null => {
  for (let at = item; at; at = siblingOf(at, travel)) {
    const row = at.querySelector<HTMLElement>(ROW)
    if (row) return row
  }
  return null
}

/** Where a row shows, in viewport coordinates; the list's overlays cover nothing of `top` to `bottom`. */
type Frame = { readonly top: number; readonly bottom: number }

const onScreen = (rect: Frame, frame: Frame): boolean => rect.bottom > frame.top && rect.top < frame.bottom

export class MessageKeys {
  readonly #options: MessageKeysOptions
  /** The message the keys are on: it has the list's tab stop. */
  #row: HTMLElement | null = null

  constructor(options: MessageKeysOptions) {
    this.#options = options
  }

  /** Attach to the list's scroll container. */
  attach(scroller: HTMLElement): Dispose {
    const doc = scroller.ownerDocument
    // On the way down, before the list reads the key as the browser's scrolling.
    const onKeyDown = (event: KeyboardEvent) => this.#onKeyDown(event, scroller)
    const onTab = (event: KeyboardEvent) => this.#onTab(event, scroller)
    const onFocusIn = (event: FocusEvent) => {
      if (event.target !== this.#row || !this.#row) return
      const label = this.#options.labelFor(rowIdOf(this.#row))
      if (label) this.#row.setAttribute("aria-label", label)
    }
    // The name is for the moment of focus: it would hide the message's own content from reading.
    const onFocusOut = (event: FocusEvent) => {
      const left = event.target as Element
      if (left.matches(ROW)) left.removeAttribute("aria-label")
    }
    const onPress = (event: MouseEvent) => {
      // A press for the menu keeps the row: focus returns to it.
      if (event.button !== 0 || event.ctrlKey) return
      // Buttons do not take focus on a press: what one opens gives it back to the list.
      if (this.#row && doc.activeElement === this.#row) this.#options.surface.focus()
      this.#hold(null)
    }
    const observer = new MutationObserver((records) => this.#onRowsChanged(records, scroller, doc))
    observer.observe(scroller.querySelector(`[${CONTENT_ATTRIBUTE}]`) ?? scroller, { childList: true })
    scroller.addEventListener("keydown", onKeyDown, true)
    // On the page: Shift+Tab comes into the list from the composer.
    doc.addEventListener("keydown", onTab, true)
    scroller.addEventListener("focusin", onFocusIn)
    scroller.addEventListener("focusout", onFocusOut)
    scroller.addEventListener("mousedown", onPress, true)
    return () => {
      observer.disconnect()
      scroller.removeEventListener("keydown", onKeyDown, true)
      doc.removeEventListener("keydown", onTab, true)
      scroller.removeEventListener("focusin", onFocusIn)
      scroller.removeEventListener("focusout", onFocusOut)
      scroller.removeEventListener("mousedown", onPress, true)
      this.#hold(null)
    }
  }

  /** Where Tab goes is the browser's to say; the messages it must not go through are out of its way while it looks. */
  #onTab(event: KeyboardEvent, scroller: HTMLElement): void {
    if (event.key !== "Tab" || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return
    const target = event.target as Element
    const row = scroller.contains(target) ? target.closest<HTMLElement>(ROW) : null
    if (row) {
      const stops = tabStopsOf(row)
      const at = stops.indexOf(target as HTMLElement)
      // Still inside the message, or back to it from its first control.
      if (event.shiftKey ? at > 0 : at < stops.length - 1) return
      if (event.shiftKey && at === 0 && row === this.#row) return
      this.#options.surface.focus()
      if (event.shiftKey) return event.preventDefault()
    } else if (target === scroller && !event.shiftKey && this.#row?.isConnected && onScreen(this.#row.getBoundingClientRect(), this.#frame(scroller))) {
      event.preventDefault()
      this.#row.focus({ preventScroll: true })
      return
    }
    const items = [...scroller.querySelectorAll<HTMLElement>(ITEM)]
    for (const item of items) item.inert = true
    // After the browser has moved the focus.
    setTimeout(() => {
      for (const item of items) item.inert = false
    })
  }

  #onKeyDown(event: KeyboardEvent, scroller: HTMLElement): void {
    if (event.defaultPrevented || event.isComposing) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const target = event.target as Element
    const row = target.closest<HTMLElement>(ROW)
    if (event.key === "Enter") {
      // Enter on a link or a button inside the message is that control's.
      if (!row || target !== row) return
      event.preventDefault()
      const rowId = rowIdOf(row)
      if (!this.#options.toggleSelected(rowId)) this.#options.openMenu(rowId)
      return
    }
    if (target.closest(USES_ARROWS)) return
    if (event.key === "End" && this.#options.surface.newerEdge.peek() !== "none") {
      event.preventDefault()
      this.#options.surface.controller.jumpToLatest()
      return
    }
    const travel = event.key === "ArrowUp" ? "up" : event.key === "ArrowDown" ? "down" : undefined
    if (!travel) return
    const next = this.#next(scroller, row, travel)
    if (!next) return
    event.preventDefault()
    if (next === "composer") this.#options.focusComposer()
    else this.#go(next, travel)
  }

  /** Where the key goes: a message, the composer after the newest one, or nowhere (the key scrolls). */
  #next(scroller: HTMLElement, row: HTMLElement | null, travel: Travel): HTMLElement | "composer" | null {
    const frame = this.#frame(scroller)
    const rect = row?.getBoundingClientRect()
    if (row && rect && onScreen(rect, frame)) {
      if (travel === "up" ? rect.top < frame.top - 1 : rect.bottom > frame.bottom + 1) return null
      const item = row.closest(ITEM)
      const next = item && messageFrom(siblingOf(item, travel), travel)
      if (next) return next
      return travel === "down" && this.#options.surface.newerEdge.peek() === "none" ? "composer" : null
    }
    // Nothing focused, or it was scrolled away: begin with what is on screen.
    const shown = [...scroller.querySelectorAll<HTMLElement>(ROW)].filter((element) => onScreen(element.getBoundingClientRect(), frame))
    return (travel === "up" ? shown.at(-1) : shown[0]) ?? null
  }

  #frame(scroller: HTMLElement): Frame {
    const rect = scroller.getBoundingClientRect()
    const insets = this.#options.surface.insets()
    return { top: rect.top + insets.top, bottom: rect.bottom - insets.bottom }
  }

  #go(row: HTMLElement, travel: Travel): void {
    const key = row.closest(ITEM)?.getAttribute(KEY_ATTRIBUTE)
    if (!key) return
    const previous = this.#row
    this.#row = row
    row.setAttribute("tabindex", "0")
    row.focus({ preventScroll: true })
    if (previous !== row) previous?.removeAttribute("tabindex")
    this.#options.surface.controller.showRow(key, travel)
  }

  #hold(row: HTMLElement | null): void {
    this.#row?.removeAttribute("tabindex")
    this.#row?.removeAttribute("aria-label")
    this.#row = row
  }

  /** The message with the tab stop left the list: pass focus on, unless it is somewhere else by now. */
  #onRowsChanged(records: readonly MutationRecord[], scroller: HTMLElement, doc: Document): void {
    const row = this.#row
    if (!row || row.isConnected) return
    this.#row = null
    const item = row.closest(ITEM)
    const record = records.find((change) => item && [...change.removedNodes].includes(item))
    const beside = (node: Node | null | undefined, travel: Travel) => {
      if (!node?.isConnected) return null
      return messageFrom(node instanceof Element ? node : siblingOf(node as CharacterData, travel), travel)
    }
    const heir = beside(record?.nextSibling, "down") ?? beside(record?.previousSibling, "up")
    const pass = () => {
      if (doc.activeElement && doc.activeElement !== doc.body) return
      // A deleted message was on screen, and so is the one beside it. A row the list let go of was far away.
      if (heir?.isConnected && onScreen(heir.getBoundingClientRect(), this.#frame(scroller))) this.#go(heir, "down")
      else this.#options.surface.focus()
    }
    if (doc.activeElement?.closest(LAYER)) {
      // Its menu, or the question whether to delete it, is still closing: focus is lost only then.
      doc.addEventListener("focusout", () => queueMicrotask(pass), { once: true })
    } else pass()
  }
}
