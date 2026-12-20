/**
 * Whether a focused element should draw its focus ring. `:focus-visible` is
 * not enough for an element a click focuses from code (a listbox, whose rows
 * hand it the focus): browsers may match it then. Here a press anywhere hides
 * the ring, and the next key brings it back.
 */

import { type ReadSignal, type Signal, signal } from "@inline/reactive"
import { disposeAll, listen } from "../foundations/dom"
import type { Part } from "../foundations/parts"

const modifierKeys = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "OS"])

export class KeyboardRing {
  readonly #visible: Signal<boolean> = signal(false)
  readonly visible: ReadSignal<boolean> = this.#visible

  readonly part: Part = {
    attach: (element) => {
      const doc = element.ownerDocument
      let pressed = false
      const disposers = [
        listen(
          doc,
          "pointerdown",
          () => {
            pressed = true
            this.#visible.set(false)
          },
          true,
        ),
        listen(
          doc,
          "keydown",
          (event: KeyboardEvent) => {
            if (event.metaKey || event.ctrlKey || event.altKey || modifierKeys.has(event.key)) return
            pressed = false
            if (doc.activeElement === element) this.#visible.set(true)
          },
          true,
        ),
        listen(element, "focus", () => this.#visible.set(!pressed && element.matches(":focus-visible"))),
        listen(element, "blur", () => this.#visible.set(false)),
      ]
      return () => {
        disposeAll(disposers)
        this.#visible.set(false)
      }
    },
  }
}
