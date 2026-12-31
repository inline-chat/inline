// @vitest-environment happy-dom
import { expect, it } from "vitest"
import { createTabLabelFit } from "./fit-labels"

it("gives up the words when they are wider than the strip, and takes them back when there is room again", () => {
  const fit = createTabLabelFit()
  const strip = document.createElement("div")
  strip.style.columnGap = "2px"
  let width = 200
  const box = (get: () => number) => () => ({ width: get() }) as DOMRect
  strip.getBoundingClientRect = box(() => width)
  document.body.append(strip)
  const add = (labelWidth: number) => {
    const tab = document.createElement("button")
    tab.style.paddingLeft = tab.style.paddingRight = tab.style.paddingInlineStart = tab.style.paddingInlineEnd = "4px"
    const label = document.createElement("span")
    label.getBoundingClientRect = box(() => labelWidth)
    tab.append(label)
    strip.append(tab)
    return fit.label.attach(label)
  }
  const detach = fit.strip.attach(strip)
  const stops = [add(60), add(60)]
  // 2 × (60 + 8) + 2.
  expect(fit.compact.peek()).toBe(false)
  // One more tab: 206.
  const third = add(60)
  expect(fit.compact.peek()).toBe(true)
  third?.()
  expect(fit.compact.peek()).toBe(false)
  width = 137
  add(0)
  expect(fit.compact.peek()).toBe(true)
  for (const stop of stops) stop?.()
  detach?.()
  strip.remove()
})
