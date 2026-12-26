/**
 * Keyboard and focus wiring for the window. Framework-free; touches the DOM
 * only when called.
 *
 * - One `keydown` listener on the window feeds the keyboard dispatcher (bubble
 *   phase, so a field that handled a key, such as the composer's Enter, has
 *   already called `preventDefault` and the dispatcher ignores it).
 * - A modal dialog keeps the app's shortcuts to itself, whichever dialog it is
 *   (`dialogHasKeyboard`): what it asks about must not change behind it.
 * - Focus regions are marked in the markup with `data-focus-region`
 *   (`sidebar`, `timeline`, `composer`); a `focusin` listener tells the
 *   dispatcher which region has focus, so region-scoped commands (Escape in
 *   the message list) resolve.
 * - The focus guard: when the focused element is removed, hidden, disabled or
 *   made inert (a chat swapped out, a button that goes with what it did, a
 *   layer closed whose trigger is gone), focus would fall to `body`.
 *   The guard notices at the next frame and asks the shell to put it back,
 *   or puts it in the modal dialog that is open.
 *   It never acts when focus moved to `body` because the user clicked
 *   somewhere unfocusable (the element could still hold it), so a text
 *   selection in the timeline is never disturbed.
 */

import type { KeyEventLike } from "@inline/view"

export const FOCUS_REGION_ATTRIBUTE = "data-focus-region"

/** On a form the session keeps, on a page that has others too (the profile in Settings): Escape leaves the page from its fields. */
export const KEPT_FORM_ATTRIBUTE = "data-kept-form"

export type FocusRegionName = "sidebar" | "timeline" | "composer"

type ClosestLike = { closest?(selector: string): { getAttribute(name: string): string | null } | null }

/** The region a focus target is in, from the nearest `data-focus-region` ancestor. */
export const regionOf = (target: unknown): FocusRegionName | undefined => {
  const element = target as ClosestLike | null
  if (!element || typeof element.closest !== "function") return undefined
  const value = element.closest(`[${FOCUS_REGION_ATTRIBUTE}]`)?.getAttribute(FOCUS_REGION_ATTRIBUTE)
  return value === "sidebar" || value === "timeline" || value === "composer" ? value : undefined
}

export type KeyboardLike = {
  handleKeyDown(event: KeyEventLike): unknown
  setFocusScopes(scopes: readonly string[]): void
  /** A modal layer already decides which commands run (Quick Search, the media viewer). */
  readonly hasModalLayer: { peek(): boolean }
}

/** The modal dialog that is open, if any: nothing behind it can be used. */
const modalDialog = (doc: Document) => [...doc.querySelectorAll<HTMLElement>('dialog[open][aria-modal="true"]')].at(-1)

/** A modal dialog without a keyboard layer of its own is open: no command runs behind it. */
const dialogHasKeyboard = (doc: Document, keyboard: KeyboardLike): boolean => !keyboard.hasModalLayer.peek() && !!modalDialog(doc)

/** Bind the window's keyboard and focus regions. Returns the unbind function. */
export const bindWindowKeyboard = (win: Window, keyboard: KeyboardLike): (() => void) => {
  const onKeyDown = (event: KeyboardEvent) => {
    if (!dialogHasKeyboard(win.document, keyboard)) keyboard.handleKeyDown(event)
  }
  const onFocusIn = (event: FocusEvent) => {
    const region = regionOf(event.target)
    keyboard.setFocusScopes(region ? [region] : [])
  }
  win.addEventListener("keydown", onKeyDown)
  win.document.addEventListener("focusin", onFocusIn)
  return () => {
    win.removeEventListener("keydown", onKeyDown)
    win.document.removeEventListener("focusin", onFocusIn)
  }
}

/** Whether it could have the focus again: still in the page, shown and in use. */
const canHoldFocus = (element: Element): boolean =>
  element.isConnected &&
  element.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true }) &&
  !element.matches(":disabled") &&
  !element.closest("[inert]")

/**
 * Watches for focus lost by an element that can no longer hold it. `restore` is told whether the
 * last thing the user did was a press: no focus ring may show then. Returns the unbind function.
 */
export const bindFocusGuard = (win: Window, restore: (byPointer: boolean) => void): (() => void) => {
  const doc = win.document
  let scheduled = false
  let byPointer = false
  const onInput = (event: Event) => {
    // A modifier alone, or a click with one held, is not the keyboard at work.
    if (!/^(Shift|Control|Alt|Meta)$/.test((event as KeyboardEvent).key)) byPointer = event.type === "pointerdown"
  }
  const onFocusOut = (event: FocusEvent) => {
    const left = event.target as Element | null
    if (event.relatedTarget !== null || !left || scheduled) return
    scheduled = true
    win.requestAnimationFrame(() => {
      scheduled = false
      const active = doc.activeElement
      const lost = active === null || active === doc.body
      if (!lost || !doc.hasFocus() || canHoldFocus(left)) return
      const dialog = modalDialog(doc)
      if (dialog) focusOnce(dialog)
      else restore(byPointer)
    })
  }
  doc.addEventListener("focusout", onFocusOut)
  for (const type of ["pointerdown", "keydown"]) doc.addEventListener(type, onInput, true)
  return () => {
    doc.removeEventListener("focusout", onFocusOut)
    for (const type of ["pointerdown", "keydown"]) doc.removeEventListener(type, onInput, true)
  }
}

/** Focus an element without scrolling the page (`timeline-and-composer.md`, "Feel"). */
export const focusWithoutScroll = (element: HTMLElement | null | undefined): boolean => {
  if (!element) return false
  element.focus({ preventScroll: true })
  return element.ownerDocument.activeElement === element
}

/** Focus something a click must not focus: it can hold focus only this once. */
export const focusOnce = (element: HTMLElement): boolean => {
  element.tabIndex = -1
  element.addEventListener("blur", () => element.removeAttribute("tabindex"), { once: true })
  return focusWithoutScroll(element)
}
