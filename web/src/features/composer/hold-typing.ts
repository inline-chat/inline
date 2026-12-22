/**
 * Keep what is typed while something that takes typing is still loading.
 *
 * Mod+F and Mod+K open features whose code loads on first use. Until their
 * field exists, focus is still in the composer, so the search text would go
 * into the message being written (and Enter would send it). Between the
 * shortcut and the field, this holds typed characters instead; whoever opens
 * the field takes them with `release()` and puts them in it.
 *
 * Only plain typing is held: Backspace removes the last character, Enter
 * does nothing, shortcuts and navigation keys pass. Escape or a press of the
 * pointer cancels: the reader moved on, so the late field must not open.
 */

import { isComposingEvent } from "@inline/view"
import { typesCharacter } from "./text"

export type HeldTyping = {
  /** Stop holding, and take what was typed. Empty after the first call or a cancel. */
  release(): string
}

/** Hold from now until `release()`. `view` is the window: its capture listeners run before the document's and every field's. */
export const holdTyping = (view: Pick<Window, "addEventListener" | "removeEventListener">, onCancel: () => void): HeldTyping => {
  let typed: string[] = []
  const stop = () => {
    view.removeEventListener("keydown", onKeyDown, { capture: true })
    view.removeEventListener("pointerdown", cancel, { capture: true })
  }
  const release = () => {
    stop()
    const text = typed.join("")
    typed = []
    return text
  }
  const cancel = () => {
    release()
    onCancel()
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || isComposingEvent(event)) return
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey
    if (typesCharacter(event) || (plain && event.key === " ")) typed.push(event.key)
    else if (plain && event.key === "Backspace") typed.pop()
    else if (plain && event.key === "Escape") cancel()
    else if (event.key !== "Enter") return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  view.addEventListener("keydown", onKeyDown, { capture: true })
  view.addEventListener("pointerdown", cancel, { capture: true })
  return { release }
}
