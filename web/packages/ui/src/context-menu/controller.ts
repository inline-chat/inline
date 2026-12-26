/**
 * ContextMenu: a menu opened by secondary click, the context menu key, or
 * Shift+F10, anchored at the pointer (or at the target for keyboard opening).
 * Capturing the request is `ContextMenuTrigger`'s job (`trigger.ts`).
 */

import { activeElementOf, type Rect, rectOf } from "../foundations/dom"
import type { Part } from "../foundations/parts"
import { MenuController, type MenuOptions } from "../menu/controller"
import { type ContextMenuInvocation, type ContextMenuRequestEvent, ContextMenuTrigger } from "./trigger"

export type ContextMenuOptions = MenuOptions & {
  /**
   * Return false to let the browser's own menu show (in editable text, for
   * example). Gets the `contextmenu` event, or the `keydown` of Shift+F10.
   * (Method syntax: a handler typed for `MouseEvent` alone still fits.)
   */
  shouldOpen?(event: ContextMenuRequestEvent): boolean
}

export class ContextMenuController {
  readonly menu: MenuController
  readonly #trigger: ContextMenuTrigger

  constructor(options: ContextMenuOptions) {
    this.menu = new MenuController({ placement: "bottom-start", offset: 2, ...options })
    this.#trigger = new ContextMenuTrigger({
      ...(options.shouldOpen ? { shouldOpen: options.shouldOpen } : {}),
      onInvoke: (invocation) => this.openFor(invocation),
    })
  }

  /**
   * A click on a button that opens this menu (`aria-haspopup="menu"`): open
   * above or below it, or close the menu when it is open from that button.
   * Set `keyboard` for a click a key made (`event.detail === 0`).
   */
  toggleFrom(button: Element, options: { keyboard?: boolean } = {}): void {
    if (this.menu.isOpenFrom(button)) this.menu.close()
    else this.openAt(rectOf(button), { ...options, button })
  }

  /**
   * Open at a rectangle, as from the keyboard when `keyboard` is set. For a
   * button's own menu use `toggleFrom`, or a second click opens it again.
   */
  openAt(anchor: Rect, options: { keyboard?: boolean; returnFocus?: HTMLElement | null; button?: Element | null } = {}): void {
    // No DOM (a test in Node): nothing has focus.
    const active = typeof document === "undefined" ? null : activeElementOf(document)
    const focused = active && active !== document.body && "focus" in active ? (active as HTMLElement) : null
    this.openFor({
      anchor,
      keyboard: options.keyboard ?? false,
      target: active,
      returnFocus: options.returnFocus !== undefined ? options.returnFocus : focused,
      button: options.button ?? null,
    })
  }

  /**
   * Open for a captured request: at the point for a pointer, at the target
   * with the first item highlighted for the keyboard; focus returns to what
   * had it when the request was made.
   */
  openFor(invocation: ContextMenuInvocation): void {
    this.menu.close({ restoreFocus: false })
    this.menu.open({
      anchor: invocation.anchor,
      highlight: invocation.keyboard ? "first" : "none",
      returnFocus: invocation.returnFocus,
      button: invocation.button ?? null,
    })
  }

  /** The region that responds to secondary click. */
  get target(): Part {
    return this.#trigger.target
  }

  get content(): Part {
    return this.menu.content
  }

  item(id: string): Part {
    return this.menu.item(id)
  }

  dispose(): void {
    this.menu.dispose()
  }
}
