/**
 * Keeps the selected tab in view in a strip narrower than its tabs. Scrolls
 * the strip alone (`scrollIntoView` would move the page too), when the
 * selection changes and when the strip gets its size or a new one.
 */

import { effect } from "@inline/reactive"
import type { Part } from "../foundations/parts"
import type { TabsController } from "./controller"

/** How far to scroll so `item` is inside `strip`; 0 when it is. Physical pixels, so it holds in right to left. */
export const scrollDelta = (strip: { left: number; right: number }, item: { left: number; right: number }): number =>
  item.left < strip.left ? item.left - strip.left : item.right > strip.right ? Math.min(item.right - strip.right, item.left - strip.left) : 0

export const revealSelectedTab = (controller: Pick<TabsController, "selectedId" | "tabDomId">): Part => ({
  attach: (strip) => {
    let frame = 0
    const reveal = () => {
      const id = controller.selectedId.peek()
      const tab = id === null ? null : strip.ownerDocument.getElementById(controller.tabDomId(id))
      if (!tab) return
      const edge = strip.getBoundingClientRect()
      const style = getComputedStyle(strip)
      // Inside the strip's own padding, so the first and last tabs scroll all the way.
      const room = { left: edge.left + (parseFloat(style.paddingLeft) || 0), right: edge.right - (parseFloat(style.paddingRight) || 0) }
      const delta = scrollDelta(room, tab.getBoundingClientRect())
      if (delta !== 0) strip.scrollLeft += delta
    }
    const stop = effect(() => {
      controller.selectedId.get()
      // After the tab took its selected style, before the next paint.
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(reveal)
    })
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reveal)
    resize?.observe(strip)
    return () => {
      stop()
      cancelAnimationFrame(frame)
      resize?.disconnect()
    }
  },
})
