// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { watchKeyboard } from "./keyboard-cover"

const phone = () => {
  const visual = Object.assign(new EventTarget(), { height: 844, scale: 1, offsetTop: 0 })
  const root = document.documentElement
  Object.defineProperty(root, "clientHeight", { value: 844, configurable: true })
  const scrollTo = vi.fn()
  const view = { visualViewport: visual, document, scrollY: 0, scrollTo } as unknown as Window
  const say = (change: Partial<{ height: number; scale: number; offsetTop: number }>, event = "resize") => {
    Object.assign(visual, change)
    visual.dispatchEvent(new Event(event))
  }
  return { view, say, scrollTo, keyboard: () => root.style.getPropertyValue("--keyboard-height"), bottom: () => root.style.getPropertyValue("--safe-bottom"), top: () => root.style.getPropertyValue("--safe-top") }
}

describe("the keyboard Safari lays over the page", () => {
  let stop = () => {}
  afterEach(() => stop())

  it("shortens the window while it is up, with no room for the home bar under it", () => {
    const { view, say, keyboard, bottom } = phone()
    stop = watchKeyboard(view)
    expect(keyboard()).toBe("")
    say({ height: 508 })
    expect([keyboard(), bottom()]).toEqual(["336px", "0px"])
    say({ height: 844 })
    expect([keyboard(), bottom()]).toEqual(["", ""])
  })

  it("takes back the move of the page that would put the title off the screen, and is where it can be seen until then", () => {
    const { view, say, scrollTo, keyboard, top } = phone()
    stop = watchKeyboard(view)
    say({ height: 508, offsetTop: 200 })
    expect([top(), keyboard()]).toEqual(["200px", "136px"])
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
    say({ offsetTop: 0 }, "scroll")
    expect([top(), keyboard()]).toEqual(["", "336px"])
  })

  it("shows the field that was under it", () => {
    const { view, say } = phone()
    stop = watchKeyboard(view)
    const field = document.body.appendChild(document.createElement("input"))
    field.scrollIntoView = vi.fn()
    field.focus()
    say({ height: 508 })
    expect(field.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" })
    field.remove()
  })

  it("leaves a page zoomed in with two fingers alone", () => {
    const { view, say, keyboard, scrollTo } = phone()
    stop = watchKeyboard(view)
    say({ height: 422, scale: 2, offsetTop: 100 }, "scroll")
    expect(keyboard()).toBe("")
    expect(scrollTo).not.toHaveBeenCalled()
  })
})
