// @vitest-environment happy-dom
import { expect, it } from "vitest"
import { TabsController } from "./controller"
import { revealSelectedTab, scrollDelta } from "./reveal-selected"

it("scrolls only as far as the tab needs, and shows the start of one wider than the strip", () => {
  const strip = { left: 10, right: 110 }
  expect(scrollDelta(strip, { left: 20, right: 60 })).toBe(0)
  expect(scrollDelta(strip, { left: 90, right: 150 })).toBe(40)
  expect(scrollDelta(strip, { left: -30, right: 20 })).toBe(-40)
  expect(scrollDelta(strip, { left: 60, right: 260 })).toBe(50)
})

it("brings the selected tab into the strip when the selection changes", async () => {
  const controller = new TabsController({ tabs: () => [{ id: "a" }, { id: "b" }], selected: "a" })
  const strip = document.createElement("div")
  const rect = (left: number, right: number) => ({ left, right }) as DOMRect
  strip.getBoundingClientRect = () => rect(0, 100)
  for (const [index, id] of ["a", "b"].entries()) {
    const tab = document.createElement("button")
    tab.id = controller.tabDomId(id)
    tab.getBoundingClientRect = () => rect(index * 80 - strip.scrollLeft, index * 80 + 80 - strip.scrollLeft)
    strip.append(tab)
  }
  document.body.append(strip)
  const detach = revealSelectedTab(controller).attach(strip)
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
  await frame()
  expect(strip.scrollLeft).toBe(0)
  controller.select("b")
  await frame()
  expect(strip.scrollLeft).toBe(60)
  detach?.()
  strip.remove()
})
