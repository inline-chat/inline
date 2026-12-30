// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MessageActionsController } from "./actions"

describe("a finger moving a message to reply to it", () => {
  let actions: MessageActionsController
  let list: HTMLElement
  let detach: void | (() => void)
  let direction: 1 | -1
  const reply = vi.fn()
  const clicked = vi.fn()

  beforeEach(() => {
    direction = -1
    reply.mockReset()
    clicked.mockReset()
    document.body.innerHTML = `<div id="list">
      <div data-message-row="7:1"><p id="words">Hello</p><pre id="code" style="overflow-x: auto"><code id="line">x</code></pre><canvas role="slider"></canvas></div>
      <div data-message-row="7:2"><p id="sending">Sending</p></div>
    </div>`
    list = document.getElementById("list")!
    list.addEventListener("click", clicked)
    Element.prototype.animate = vi.fn() as never
    actions = new MessageActionsController({
      swipeToReply: () => direction,
      actionsFor: (rowId) => [{ id: "reply", label: "Reply", enabled: rowId === "7:1", run: (invocation) => reply(invocation.rowId) }],
    })
    detach = actions.list.attach(list)
  })
  afterEach(() => detach?.())

  const row = () => list.firstElementChild as HTMLElement
  const pointer = (type: string, on: string, x: number, y: number, init: PointerEventInit = {}) =>
    document.querySelector(on)!.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, pointerType: "touch", isPrimary: true, ...init }))
  /** From 200, 300 by `x`, `y`, in ten steps. */
  const move = (x: number, y: number, on = "#words", init?: PointerEventInit, from = 200) => {
    pointer("pointerdown", on, from, 300, init)
    for (let step = 1; step <= 10; step++) pointer("pointermove", on, from + (x * step) / 10, 300 + (y * step) / 10, init)
  }
  const lift = (on = "#words", init?: PointerEventInit) => pointer("pointerup", on, 0, 0, init)
  const view = () => actions.swipe!.view.peek()

  it("follows the finger, and replies once let go past 60 px", () => {
    move(-50, 5)
    expect(row().style.translate).toBe("-40px")
    expect(view()).toMatchObject({ side: "right", progress: 0.5, ready: false })
    pointer("pointermove", "#words", 125, 305)
    expect(view()?.ready).toBe(true)
    // No further than 80 px.
    pointer("pointermove", "#words", 40, 305)
    expect(row().style.translate).toBe("-80px")
    expect(reply).not.toHaveBeenCalled()
    lift()
    expect(reply.mock.calls).toEqual([["7:1"]])
    expect(row().style.translate).toBe("")
    expect(view()).toBeUndefined()
    // The finger pressed nothing.
    pointer("click", "#words", 40, 305)
    expect(clicked).not.toHaveBeenCalled()
  })

  it("goes back without a reply after a short way, or when the browser takes the finger", () => {
    move(-60, 0)
    lift()
    move(-100, 0)
    pointer("pointercancel", "#words", 100, 300)
    expect(row().style.translate).toBe("")
    expect(reply).not.toHaveBeenCalled()
  })

  it("goes the way the account chose, and no other", () => {
    move(100, 0)
    expect(view()).toBeUndefined()
    lift()
    direction = 1
    move(100, 0)
    expect(view()).toMatchObject({ side: "left", ready: true })
    lift()
    expect(reply).toHaveBeenCalledTimes(1)
  })

  it("leaves scrolling, a mouse, the window's edge and a second finger alone", () => {
    move(-70, 60)
    lift()
    move(-100, 0, "#words", { pointerType: "mouse" })
    lift("#words", { pointerType: "mouse" })
    direction = 1
    move(100, 0, "#words", {}, 10)
    lift()
    direction = -1
    move(-100, 0)
    pointer("pointerdown", "#words", 100, 200, { pointerId: 2, isPrimary: false })
    lift()
    expect(reply).not.toHaveBeenCalled()
  })

  it("leaves what scrolls or slides sideways itself alone, and a message that takes no reply", () => {
    const code = document.getElementById("code")!
    Object.defineProperty(code, "clientWidth", { value: 100 })
    const width = vi.fn(() => 300)
    Object.defineProperty(code, "scrollWidth", { get: width })
    move(-100, 0, "#line")
    lift("#line")
    move(-100, 0, "canvas")
    lift("canvas")
    move(-100, 0, "#sending")
    lift("#sending")
    expect(reply).not.toHaveBeenCalled()
    // Code that fits has nothing to scroll.
    width.mockReturnValue(100)
    move(-100, 0, "#line")
    lift("#line")
    expect(reply).toHaveBeenCalledTimes(1)
  })

  it("does nothing while messages are selected, or once a long press opened the menu", () => {
    actions.setSelecting(true)
    move(-100, 0)
    lift()
    actions.setSelecting(false)
    pointer("pointerdown", "#words", 200, 300)
    actions.openMenu("7:1", { x: 200, y: 300, width: 0, height: 0 })
    pointer("pointermove", "#words", 100, 300)
    lift()
    expect(reply).not.toHaveBeenCalled()
    actions.dispose()
  })
})
