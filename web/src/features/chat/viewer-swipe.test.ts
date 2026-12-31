// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SWIPE_GAP, ViewerSwipe } from "./viewer-swipe"

describe("a finger on the media viewer", () => {
  let swipe: ViewerSwipe
  let stage: HTMLElement
  let detach: () => void
  let now: number
  let zoomed: boolean
  let menuOpen: boolean
  let at: number
  const close = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    now = 1_000
    zoomed = false
    menuOpen = false
    at = 1
    close.mockReset()
    document.body.innerHTML = '<div id="stage"><img></div>'
    stage = document.getElementById("stage")!
    Object.defineProperty(stage, "clientWidth", { value: 400 })
    swipe = new ViewerSwipe({ zoomed: () => zoomed, menuOpen: () => menuOpen, has: (by) => at + by >= 0 && at + by < 3, step: (by) => void (at += by), close })
    detach = swipe.part.attach(stage)
  })
  afterEach(() => {
    detach()
    vi.useRealTimers()
  })

  const pointer = (type: string, x: number, y: number, init: PointerEventInit = {}) => {
    const event = new PointerEvent(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, pointerType: "touch", isPrimary: true, ...init })
    Object.defineProperty(event, "timeStamp", { value: now })
    stage.firstElementChild!.dispatchEvent(event)
  }
  /** From 200, 300 by `x`, `y`, in `ms`. */
  const move = (x: number, y: number, ms = 400) => {
    pointer("pointerdown", 200, 300)
    for (let step = 1; step <= 10; step++) {
      now += ms / 10
      pointer("pointermove", 200 + (x * step) / 10, 300 + (y * step) / 10)
    }
  }
  const lift = (x: number, y: number) => pointer("pointerup", 200 + x, 300 + y)
  const view = () => swipe.view.peek()

  it("sideways past a quarter of the width brings the next one, which is there when it has come", () => {
    move(-150, 20)
    expect(view()).toEqual({ x: -150, y: 0, glides: false, beside: 1 })
    lift(-150, 20)
    expect(view()).toEqual({ x: -400 - SWIPE_GAP, y: 0, glides: true, beside: 1 })
    expect(at).toBe(1)
    vi.runAllTimers()
    expect(at).toBe(2)
    expect(view()).toEqual({ x: 0, y: 0, glides: false })
  })

  it("the other way brings the one before, and right to left is mirrored", () => {
    move(150, 0)
    lift(150, 0)
    vi.runAllTimers()
    expect(at).toBe(0)
    stage.style.direction = "rtl"
    move(150, 0)
    lift(150, 0)
    vi.runAllTimers()
    expect(at).toBe(1)
  })

  it("a short way goes back, unless it is a flick", () => {
    move(-60, 0)
    lift(-60, 0)
    expect(view()).toMatchObject({ x: 0, glides: true })
    vi.runAllTimers()
    expect(at).toBe(1)
    move(-60, 0, 60)
    lift(-60, 0)
    vi.runAllTimers()
    expect(at).toBe(2)
  })

  it("gives a little where there is none", () => {
    at = 2
    move(-300, 0)
    expect(view()).toEqual({ x: -100, y: 0, glides: false })
    lift(-300, 0)
    vi.runAllTimers()
    expect(at).toBe(2)
  })

  it("a second swipe does not wait for the first to come", () => {
    at = 0
    for (let i = 0; i < 2; i++) {
      move(-150, 0)
      lift(-150, 0)
    }
    vi.runAllTimers()
    expect(at).toBe(2)
  })

  it("closes when pulled down past 120, and goes back before that", () => {
    move(10, 100)
    expect(view()).toMatchObject({ x: 0, y: 100 })
    lift(10, 100)
    expect(close).not.toHaveBeenCalled()
    vi.runAllTimers()
    move(10, 130)
    lift(10, 130)
    expect(close).toHaveBeenCalledOnce()
  })

  it("is no press: the click after it neither zooms nor closes, and the next one does", () => {
    const click = vi.fn()
    document.body.addEventListener("click", click)
    move(-60, 0)
    lift(-60, 0)
    stage.click()
    expect(click).not.toHaveBeenCalled()
    pointer("pointerdown", 200, 300)
    lift(0, 0)
    stage.click()
    expect(click).toHaveBeenCalledOnce()
    document.body.removeEventListener("click", click)
  })

  it("moves nothing under the menu a long press opened", () => {
    pointer("pointerdown", 200, 300)
    menuOpen = true
    now += 600
    pointer("pointermove", 200, 450)
    expect(view().y).toBe(0)
    lift(0, 150)
    expect(close).not.toHaveBeenCalled()
  })

  it("leaves a photo that is zoomed in, two fingers and a mouse alone", () => {
    zoomed = true
    move(-150, 0)
    expect(view().x).toBe(0)
    lift(-150, 0)
    zoomed = false
    pointer("pointerdown", 200, 300)
    pointer("pointerdown", 250, 300, { pointerId: 2, isPrimary: false })
    pointer("pointermove", 100, 300)
    expect(view().x).toBe(0)
    lift(-100, 0)
    pointer("pointerdown", 200, 300, { pointerType: "mouse" })
    pointer("pointermove", 50, 300, { pointerType: "mouse" })
    expect(view().x).toBe(0)
  })
})
