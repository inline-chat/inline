// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest"
import { KeyboardRing } from "./keyboard-ring"

afterEach(() => document.body.replaceChildren())

it("no ring after a click, even when the browser says focus-visible; the next key shows it", () => {
  const element = document.createElement("div")
  element.tabIndex = 0
  document.body.append(element)
  vi.spyOn(element, "matches").mockReturnValue(true)
  const ring = new KeyboardRing()
  const detach = ring.part.attach(element)

  element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
  element.focus()
  expect(ring.visible.peek()).toBe(false)
  element.dispatchEvent(new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }))
  expect(ring.visible.peek()).toBe(false)
  element.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
  expect(ring.visible.peek()).toBe(true)
  element.blur()
  expect(ring.visible.peek()).toBe(false)
  element.focus()
  expect(ring.visible.peek()).toBe(true)
  detach()
  expect(ring.visible.peek()).toBe(false)
})
