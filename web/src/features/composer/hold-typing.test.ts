// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { holdTyping } from "./hold-typing"
import { listenTypeAnywhere } from "./type-anywhere"
import type { ComposerModel } from "./model"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
  document.body.replaceChildren()
})

/** A focused field, and presses on it that land in it unless something took the key. */
const setup = () => {
  const field = document.createElement("textarea")
  document.body.append(field)
  field.focus()
  const press = (key: string, extra: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })
    field.dispatchEvent(event)
    if (!event.defaultPrevented && key.length === 1 && !event.metaKey && !event.ctrlKey) field.value += key
    return event
  }
  const cancel = vi.fn()
  const held = holdTyping(window, cancel)
  cleanup.push(() => held.release())
  return { field, press, cancel, held }
}

describe("holding what is typed while something opens", () => {
  it("keeps typed characters from the field that has focus, and hands them over once", () => {
    const t = setup()
    for (const key of ["d", "É", " ", "پ", "7"]) expect(t.press(key).defaultPrevented).toBe(true)
    expect(t.field.value).toBe("")
    expect(t.held.release()).toBe("dÉ پ7")
    expect(t.held.release()).toBe("")
    // Released: keys go where focus is again.
    t.press("x")
    expect(t.field.value).toBe("x")
  })

  it("Backspace removes the last character, and Enter does nothing", () => {
    const t = setup()
    t.press("a")
    t.press("👍")
    expect(t.press("Backspace").defaultPrevented).toBe(true)
    expect(t.press("Enter").defaultPrevented).toBe(true)
    expect(t.held.release()).toBe("a")
  })

  it("shortcuts and navigation keys pass", () => {
    const t = setup()
    expect(t.press("k", { metaKey: true }).defaultPrevented).toBe(false)
    expect(t.press("ArrowUp").defaultPrevented).toBe(false)
    expect(t.press("Tab").defaultPrevented).toBe(false)
    expect(t.held.release()).toBe("")
  })

  it("Escape, or a press of the pointer, cancels and lets go", () => {
    for (const act of ["escape", "pointer"] as const) {
      const t = setup()
      t.press("a")
      if (act === "escape") expect(t.press("Escape").defaultPrevented).toBe(true)
      else t.field.dispatchEvent(new Event("pointerdown", { bubbles: true }))
      expect(t.cancel).toHaveBeenCalledTimes(1)
      t.press("b")
      expect(t.field.value).toBe("b")
      expect(t.held.release()).toBe("")
      document.body.replaceChildren()
    }
  })

  it("type anywhere does not move focus for a held key", () => {
    const focus = vi.fn(() => true)
    const model = { platform: "mac", focused: { peek: () => false }, focus } as unknown as ComposerModel
    cleanup.push(listenTypeAnywhere(document, () => model))
    const button = document.createElement("button")
    document.body.append(button)
    const held = holdTyping(window, () => {})
    cleanup.push(() => held.release())
    button.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }))
    expect(focus).not.toHaveBeenCalled()
    expect(held.release()).toBe("a")
  })
})
