// @vitest-environment happy-dom
/** The Nudge button: a click sends, a hold asks and does not send, a short hold is a click. */
import { mount, type Mounted } from "@inline/reactive/solid/testing"
import { signal } from "@inline/reactive"
import { flush } from "solid-js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatMenus } from "./chat-menus"
import { NUDGE_HOLD } from "./nudge"
import { NudgeButton } from "./NudgeButton"

let mounted: Mounted | undefined
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  mounted?.unmount()
  vi.useRealTimers()
})

const open = () => {
  const nudge = { sending: signal(false), send: vi.fn(), askUrgent: vi.fn() }
  mounted = mount(() => <NudgeButton menus={{ nudge, nudges: () => [] } as unknown as ChatMenus} />)
  const button = mounted.container.querySelector("button")!
  const pointer = (type: string, x = 0) => {
    button.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { button: 0, clientX: x, clientY: 0 }))
    flush()
  }
  const click = (detail = 1) => button.dispatchEvent(Object.assign(new MouseEvent("click", { bubbles: true, detail })))
  return { nudge, button, pointer, click, ring: () => mounted!.container.querySelector("circle") }
}

describe("the Nudge button", () => {
  it("sends on a click, also after a short press, and from the keyboard", () => {
    const { nudge, button, pointer, click } = open()
    expect(button.getAttribute("aria-label")).toBe("Send Nudge")
    pointer("pointerdown")
    vi.advanceTimersByTime(NUDGE_HOLD.ms - 100)
    pointer("pointerup")
    click()
    click(0)
    vi.advanceTimersByTime(NUDGE_HOLD.ms)
    expect(nudge.send).toHaveBeenCalledTimes(2)
    expect(nudge.askUrgent).not.toHaveBeenCalled()
  })

  it("asks about an Urgent Nudge when held, and sends nothing when let go", () => {
    const { nudge, pointer, click, ring } = open()
    pointer("pointerdown")
    expect(ring()).not.toBeNull()
    vi.advanceTimersByTime(NUDGE_HOLD.ms)
    flush()
    expect(nudge.askUrgent).toHaveBeenCalledTimes(1)
    expect(ring()).toBeNull()
    pointer("pointerup")
    click()
    expect(nudge.send).not.toHaveBeenCalled()
  })

  it("nudges once while Return is held", () => {
    const { button } = open()
    const press = (repeat: boolean) => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat })
      button.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect([press(false), press(true), press(true)]).toEqual([false, true, true])
  })

  it("lets go of a hold that moves away", () => {
    const { nudge, pointer } = open()
    pointer("pointerdown")
    pointer("pointermove", NUDGE_HOLD.movement + 1)
    vi.advanceTimersByTime(NUDGE_HOLD.ms)
    expect(nudge.askUrgent).not.toHaveBeenCalled()
  })
})
