// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { bindFocusGuard } from "./focus"

let stop: () => void
let restored: number
let quiet: boolean | undefined

/** happy-dom draws nothing, so a test says whether the field is shown. */
const field = (parent: HTMLElement = document.body) => {
  const input = document.createElement("input")
  input.checkVisibility = () => true
  parent.append(input)
  return input
}
const frame = () => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)))
/** As the browser does it: a frame after the element can no longer hold the focus, the page has it. */
const lose = async (element: HTMLElement) => {
  element.blur()
  await frame()
}

beforeEach(() => {
  restored = 0
  vi.spyOn(document, "hasFocus").mockReturnValue(true)
  stop = bindFocusGuard(window, (byPointer) => {
    restored++
    quiet = byPointer
  })
})
afterEach(async () => {
  stop()
  await frame()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe("the focus guard", () => {
  it("acts when the element that had the focus is removed", async () => {
    const input = field()
    input.focus()
    input.addEventListener("focusout", () => queueMicrotask(() => input.remove()))
    await lose(input)
    expect(restored).toBe(1)
  })

  it("acts when it is still in the page but no longer shown, as in a dialog that closed", async () => {
    const input = field()
    input.focus()
    input.checkVisibility = () => false
    await lose(input)
    expect(restored).toBe(1)
  })

  it("acts when it can no longer be used: disabled, or in a part of the page that is inert", async () => {
    const used = field()
    used.focus()
    // happy-dom's own blur does nothing on a disabled field, where Chrome takes the focus from it.
    used.blur()
    used.disabled = true
    await frame()
    expect(restored).toBe(1)

    const part = document.createElement("div")
    document.body.append(part)
    const input = field(part)
    input.focus()
    part.setAttribute("inert", "")
    await lose(input)
    expect(restored).toBe(2)
  })

  it("puts it in the dialog that is open over the page, not behind it", async () => {
    const dialog = document.createElement("dialog")
    dialog.setAttribute("open", "")
    dialog.setAttribute("aria-modal", "true")
    document.body.append(dialog)
    const input = field(dialog)
    input.focus()
    input.checkVisibility = () => false
    await lose(input)
    expect(document.activeElement).toBe(dialog)
    expect(restored).toBe(0)
    // Only this once: a click on it must not take the focus.
    dialog.blur()
    expect(dialog.hasAttribute("tabindex")).toBe(false)
  })

  it("says whether the last thing done was a press, after which no ring may show", async () => {
    for (const [event, expected] of [
      [new PointerEvent("pointerdown", { bubbles: true }), true],
      [new KeyboardEvent("keydown", { key: "Meta", metaKey: true, bubbles: true }), true],
      [new KeyboardEvent("keydown", { key: "Escape", bubbles: true }), false],
    ] as const) {
      const input = field()
      input.focus()
      input.dispatchEvent(event)
      input.checkVisibility = () => false
      await lose(input)
      expect(quiet).toBe(expected)
    }
  })

  it("leaves a click on the page alone: the element is still there to go back to", async () => {
    const input = field()
    input.focus()
    await lose(input)
    expect(restored).toBe(0)
  })

  it("leaves the focus where something else put it meanwhile", async () => {
    const input = field()
    const other = field()
    input.focus()
    input.checkVisibility = () => false
    input.blur()
    other.focus()
    await frame()
    expect(restored).toBe(0)
  })
})
