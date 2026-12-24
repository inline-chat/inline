// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { ViewerZoom, zoomAt } from "./viewer-zoom"

const photo = { width: 400, height: 300 }
const stage = { width: 600, height: 300 }
const whole = { scale: 1, x: 0, y: 0, glides: false }

describe("zoomAt", () => {
  it("keeps the point under the pointer where it is", () => {
    // 100 px right of the center and 30 px up: at twice the size that point of the photo is 200 and 60 away.
    const view = zoomAt(whole, 3, { x: 100, y: -30 }, photo, stage)
    expect(view).toMatchObject({ scale: 3, x: -200, y: 60 })
    // And back out around the same point.
    expect(zoomAt(view, 1, { x: 100, y: -30 }, photo, stage)).toMatchObject({ scale: 1, x: 0, y: 0 })
  })

  it("centers a side that fits, and never shows past an edge of one that does not", () => {
    // 1.2 times 400 still fits 600 across; 360 does not fit 300 down, by 30 on each side.
    expect(zoomAt(whole, 1.2, { x: 190, y: 149 }, photo, stage)).toMatchObject({ x: 0, y: expect.closeTo(-29.8) })
    expect(zoomAt({ ...whole, scale: 2, x: 5_000, y: -5_000 }, 2, { x: 0, y: 0 }, photo, stage)).toMatchObject({ x: 100, y: -150 })
  })
})

describe("ViewerZoom", () => {
  let zoom: ViewerZoom
  let box: HTMLElement
  let detach: () => void
  let now: number

  beforeEach(() => {
    now = 1_000
    // The stage's center is at 300, 150 of the window; the photo is 1600 pixels wide, fitted to 400.
    document.body.innerHTML = "<dialog><div><div><img></div></div></dialog>"
    box = document.querySelector("img")!.parentElement!
    const parent = box.parentElement!
    Object.defineProperties(box, { offsetWidth: { value: 400 }, offsetHeight: { value: 300 } })
    Object.defineProperties(parent, { clientWidth: { value: 600 }, clientHeight: { value: 300 } })
    parent.getBoundingClientRect = () => new DOMRect(0, 0, 600, 300)
    box.setPointerCapture = () => {}
    zoom = new ViewerZoom(() => 1600)
    detach = zoom.part.attach(box)
  })
  afterEach(() => detach())

  const at = (event: Event) => Object.defineProperty(event, "timeStamp", { value: now })
  const pointer = (type: string, x: number, y: number, pointerId = 1) =>
    box.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId, button: 0 }))
  const click = (x: number, y: number) => {
    pointer("pointerdown", x, y)
    pointer("pointerup", x, y)
    box.dispatchEvent(at(new MouseEvent("click", { bubbles: true, clientX: x, clientY: y })))
  }
  const drag = (from: [number, number], to: [number, number]) => {
    pointer("pointerdown", ...from)
    pointer("pointermove", ...to)
    pointer("pointerup", ...to)
    box.dispatchEvent(at(new MouseEvent("click", { bubbles: true, clientX: to[0], clientY: to[1] })))
  }
  const wheel = (init: WheelEventInit) => {
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init })
    // happy-dom's wheel events carry the deltas only.
    Object.defineProperties(event, { ctrlKey: { value: init.ctrlKey === true }, clientX: { value: 300 }, clientY: { value: 150 } })
    box.dispatchEvent(event)
    return event.defaultPrevented
  }
  const view = () => zoom.view.peek()

  it("a click shows the photo at its own size there, a second one fits it; a double-click counts once", () => {
    click(350, 150)
    expect(view()).toEqual({ scale: 4, x: -150, y: 0, glides: true })
    now += 100
    click(350, 150)
    expect(view().scale).toBe(4)
    now += 1_000
    click(350, 150)
    expect(view()).toEqual({ scale: 1, x: 0, y: 0, glides: true })
  })

  it("a drag moves a photo that is zoomed in up to its edges, and is not a click", () => {
    drag([300, 150], [340, 150])
    expect(view().scale).toBe(1)
    click(300, 150)
    now += 1_000
    drag([300, 150], [340, 130])
    expect(view()).toEqual({ scale: 4, x: 40, y: -20, glides: false })
    drag([300, 150], [3_000, 150])
    expect(view()).toMatchObject({ scale: 4, x: 500, y: -20 })
    // A press that barely moves is a click.
    now += 1_000
    drag([300, 150], [302, 150])
    expect(view().scale).toBe(1)
  })

  it("a trackpad's pinch zooms instead of the page; the wheel alone moves a photo that is zoomed in", () => {
    expect(wheel({ deltaY: 40 })).toBe(false)
    for (let index = 0; index < 5; index += 1) expect(wheel({ deltaY: -10, ctrlKey: true })).toBe(true)
    expect(view().scale).toBeCloseTo(Math.exp(0.5))
    // A mouse wheel's notch is a small step too.
    wheel({ deltaY: -120, ctrlKey: true })
    expect(view().scale).toBeCloseTo(Math.exp(0.75))
    expect(wheel({ deltaY: 40, deltaX: 10 })).toBe(true)
    expect(view()).toMatchObject({ x: -10, y: -40 })
    // Out never goes past the whole photo, in never past twice its own size.
    for (let index = 0; index < 40; index += 1) wheel({ deltaY: 100, ctrlKey: true })
    expect(view()).toMatchObject({ scale: 1, x: 0, y: 0 })
    for (let index = 0; index < 40; index += 1) wheel({ deltaY: -100, ctrlKey: true })
    expect(view().scale).toBe(8)
  })

  it("two fingers zoom and move it together", () => {
    click(300, 150)
    pointer("pointerdown", 250, 150, 1)
    pointer("pointerdown", 350, 150, 2)
    pointer("pointermove", 225, 150, 1)
    pointer("pointermove", 375, 150, 2)
    expect(view().scale).toBeCloseTo(6)
    expect(view().x).toBeCloseTo(0)
    // Both down by 40: the photo follows.
    pointer("pointermove", 225, 190, 1)
    pointer("pointermove", 375, 190, 2)
    expect(view().scale).toBeCloseTo(6)
    expect(view().y).toBeCloseTo(40)
    // One lifted: the other goes on as a drag.
    pointer("pointerup", 225, 190, 1)
    pointer("pointermove", 395, 190, 2)
    expect(view().scale).toBeCloseTo(6)
    expect(view().x).toBeCloseTo(20)
  })

  it("takes the zoom keys always and the arrows only while zoomed in", () => {
    expect(zoom.key("ArrowRight")).toBe(false)
    expect(zoom.key("+")).toBe(true)
    expect(zoom.key("=")).toBe(true)
    expect(view().scale).toBeCloseTo(2.25)
    // 900 wide in 600: up to 150 each way.
    expect(zoom.key("ArrowRight")).toBe(true)
    expect(view().x).toBeCloseTo(-120)
    zoom.key("ArrowRight")
    expect(view().x).toBeCloseTo(-150)
    zoom.key("ArrowUp")
    expect(view().y).toBeCloseTo(60)
    zoom.key("-")
    expect(view().scale).toBeCloseTo(1.5)
    zoom.key("0")
    expect(view()).toMatchObject({ scale: 1, x: 0, y: 0 })
    expect(zoom.key("a")).toBe(false)
    detach()
    expect(zoom.key("+")).toBe(false)
  })
})
