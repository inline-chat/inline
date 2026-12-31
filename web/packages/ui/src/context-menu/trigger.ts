/**
 * The cheap half of a context menu: capturing the request. Attach `target`
 * to a region; a secondary click, the context menu key or Shift+F10 inside
 * it becomes a `ContextMenuInvocation` (where to anchor, whether it came from
 * the keyboard, where focus goes back), and the browser's own menu is
 * prevented at once. What opens is the caller's business
 * (`ContextMenuController.openFor`).
 *
 * Long press on touch devices arrives as the platform's `contextmenu` event,
 * like a secondary click. Not on iPhone and iPad, where every browser is
 * WebKit and sends none: there a finger held still sends one itself
 * (`holdToOpen`), and all else goes on as with the platform's. Shift+F10 is also taken from `keydown`, because
 * some browsers (Chromium and Safari on macOS) fire no `contextmenu` for it;
 * where the platform fires one after our keydown, it is swallowed.
 *
 * Safari selects the word under a secondary click before it fires
 * `contextmenu`, for its own menu. That is not a selection anybody made, so
 * it is dropped before our menu asks what is selected.
 */

import { activeElementOf, type Dispose, disposeAll, listen, type Rect, rectOf } from "../foundations/dom"
import type { Part } from "../foundations/parts"

export type ContextMenuInvocation = {
  /** A zero-size point for a pointer, the target's rectangle for the keyboard. */
  readonly anchor: Rect
  readonly keyboard: boolean
  /** A finger held on the target. */
  readonly touch?: boolean
  /** Where the request happened (the event's target); null for a request made in code. */
  readonly target: Element | null
  /** What had focus when the menu was asked for: focus returns there when it closes. */
  readonly returnFocus: HTMLElement | null
  /** The button that asked, for a menu opened from one: a press on it is left to it (`MenuOpenOptions.button`). */
  readonly button?: Element | null
}

/** A `contextmenu` event, or the `keydown` of Shift+F10 or the context menu key. */
export type ContextMenuRequestEvent = MouseEvent | KeyboardEvent

export type ContextMenuTriggerOptions = {
  /**
   * Return false to let the browser's own menu show (in editable text, for
   * example). Gets the `contextmenu` event, or the `keydown` of Shift+F10.
   * (Method syntax: a handler typed for `MouseEvent` alone still fits.)
   */
  shouldOpen?(event: ContextMenuRequestEvent): boolean
  /** Called once per request, after the browser's menu was prevented. */
  onInvoke: (invocation: ContextMenuInvocation) => void
}

export const isContextMenuKey = (event: Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey">): boolean =>
  (event.key === "F10" && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) || event.key === "ContextMenu"

const focusedElement = (doc: Document): HTMLElement | null => {
  const active = activeElementOf(doc)
  return active instanceof HTMLElement && active !== doc.body ? active : null
}

/** The selected range, or undefined with nothing selected. */
const selectedRange = (doc: Document): Range | undefined => {
  const selection = doc.getSelection()
  return selection && !selection.isCollapsed && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : undefined
}

const sameRange = (a: Range | undefined, b: Range | undefined): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.startContainer === b.startContainer &&
    a.startOffset === b.startOffset &&
    a.endContainer === b.endContainer &&
    a.endOffset === b.endOffset)

/** iPadOS calls itself a Mac; no Mac has a touch screen. */
const isAppleTouch = ({ navigator }: Window): boolean =>
  /iP(hone|ad|od)/.test(navigator.platform) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)

/** A little before iOS selects the word under the finger. */
const HOLD_MS = 450
/** How far a finger held still may drift (px). */
const HOLD_SLOP = 10

/** The press a nested region is already timing. */
let timed: TouchEvent | undefined

/**
 * The start of a touch that may be a long press: a finger that stays for
 * `HOLD_MS` sends `contextmenu` to what it is on. Moving, a second finger or
 * letting go calls it off, and so does a scroll that took the thing from under
 * the finger; one that did not (an answer being written) is no reason to. When a menu took it, the end of the touch
 * is kept from becoming a click, which would press what is under the menu or
 * close it.
 */
const holdToOpen = (event: TouchEvent): void => {
  const { target } = event
  const touch = event.touches[0]
  if (!(target instanceof Element) || !touch || event.touches.length > 1 || event === timed) return
  const doc = target.ownerDocument
  const view = doc.defaultView
  if (!view || !isAppleTouch(view)) return
  timed = event
  // Selecting text and the callout are what iOS does with a long press. Links and text fields keep them:
  // regions leave those to the browser. Not a link whose region has a menu for it.
  const style = target.closest("a[href]:not([data-own-menu]), input, textarea, [contenteditable]") ? undefined : (target as HTMLElement).style
  const suppress = (value: string) => {
    style?.setProperty("-webkit-touch-callout", value)
    style?.setProperty("-webkit-user-select", value)
  }
  suppress("none")
  let opened = false
  const timer = view.setTimeout(() => {
    const under = doc.elementFromPoint(touch.clientX, touch.clientY)
    if (under && !target.contains(under)) return
    const request = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, button: 2, clientX: touch.clientX, clientY: touch.clientY })
    opened = !target.dispatchEvent(request)
  }, HOLD_MS)
  const cancel = () => view.clearTimeout(timer)
  const finish = (end: Event) => {
    cancel()
    if (opened && end.type === "touchend" && end.cancelable) end.preventDefault()
    // A picture keeps it, having nothing to select: Safari drops the tap on one whose style changes as the finger lifts.
    if (target.localName !== "img") suppress("")
    disposeAll(disposers)
  }
  const disposers = [
    listen(target, "touchmove", (move: TouchEvent) => {
      const now = move.touches[0]
      if (!now || Math.hypot(now.clientX - touch.clientX, now.clientY - touch.clientY) > HOLD_SLOP) cancel()
    }, { passive: true }),
    listen(doc, "touchstart", cancel, { capture: true, passive: true }),
    // Should the platform ever send its own, that one is the request.
    listen(doc, "contextmenu", (own: MouseEvent) => own.isTrusted && cancel(), true),
    // Touch events go to where the touch began, also once that has left the page.
    listen(target, "touchend", finish, { passive: false }),
    listen(target, "touchcancel", finish),
  ]
}

export class ContextMenuTrigger {
  readonly #options: ContextMenuTriggerOptions
  /** Set by a pointer press, cleared by a key press: tells pointer and keyboard requests apart. */
  #pointerPressed = false
  /** That press was a finger's. */
  #touched = false
  /** A keydown opened the menu; the platform's `contextmenu` for the same key is not a second request. */
  #keyboardOpened = false
  /** What was selected at the pointer press. */
  #selectionAtPress: Range | undefined

  constructor(options: ContextMenuTriggerOptions) {
    this.#options = options
  }

  /** The region that responds to secondary click and the context menu keys. */
  readonly target: Part = {
    attach: (element) => {
      const invoke = (source: Element, keyboard: boolean, point?: { x: number; y: number }) => {
        this.#options.onInvoke({
          anchor: point ? { x: point.x, y: point.y, width: 0, height: 0 } : rectOf(source),
          keyboard,
          touch: !keyboard && this.#touched,
          target: source,
          returnFocus: focusedElement(element.ownerDocument),
        })
      }
      const disposers: Dispose[] = [
        listen(element, "touchstart", holdToOpen, { passive: true }),
        listen(
          element,
          "pointerdown",
          (event: PointerEvent) => {
            this.#pointerPressed = true
            this.#touched = event.pointerType === "touch"
            this.#keyboardOpened = false
            this.#selectionAtPress = selectedRange(element.ownerDocument)
          },
          true,
        ),
        listen(
          element,
          "keydown",
          (event: KeyboardEvent) => {
            this.#pointerPressed = false
            if (!isContextMenuKey(event)) this.#keyboardOpened = false
          },
          true,
        ),
        listen(element, "keydown", (event: KeyboardEvent) => {
          // Only Shift+F10 here: the context menu key always fires `contextmenu`.
          if (event.key !== "F10" || !isContextMenuKey(event) || event.defaultPrevented) return
          if (this.#options.shouldOpen && !this.#options.shouldOpen(event)) return
          event.preventDefault()
          this.#keyboardOpened = true
          invoke(event.target instanceof Element ? event.target : element, true)
        }),
        listen(element, "contextmenu", (event: MouseEvent) => {
          if (event.defaultPrevented) return
          const fromKeyboard = !this.#pointerPressed
          this.#pointerPressed = false
          if (fromKeyboard && this.#keyboardOpened) {
            this.#keyboardOpened = false
            event.preventDefault()
            return
          }
          if (this.#options.shouldOpen && !this.#options.shouldOpen(event)) return
          event.preventDefault()
          const source = event.target instanceof Element ? event.target : element
          if (fromKeyboard) return invoke(source, true)
          const doc = element.ownerDocument
          if (!sameRange(selectedRange(doc), this.#selectionAtPress)) doc.getSelection()?.removeAllRanges()
          this.#selectionAtPress = undefined
          invoke(source, false, { x: event.clientX, y: event.clientY })
        }),
      ]
      return () => disposeAll(disposers)
    },
  }
}
