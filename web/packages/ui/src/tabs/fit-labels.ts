/**
 * Whether a strip of tabs has room for its words; without it the tabs show
 * their icons (Mac `PeerInfoMacTabBar`, `ViewThatFits`). The words are
 * measured where they are drawn, so a tab that shows its icon keeps its word
 * in the document, unseen, at the width it would take.
 */

import { signal, type ReadSignal } from "@inline/reactive"
import type { Part } from "../foundations/parts"

export type TabLabelFit = {
  /** The words do not fit: draw icons. */
  readonly compact: ReadSignal<boolean>
  /** The strip that holds the tabs. */
  readonly strip: Part
  /** Each tab's word, inside its button. */
  readonly label: Part
}

const px = (value: string): number => parseFloat(value) || 0

export const createTabLabelFit = (): TabLabelFit => {
  const compact = signal(false)
  const labels = new Set<HTMLElement>()
  let strip: HTMLElement | undefined

  const measure = () => {
    if (!strip || labels.size === 0) return
    const style = getComputedStyle(strip)
    let needed = px(style.paddingInlineStart) + px(style.paddingInlineEnd) + px(style.columnGap) * (labels.size - 1)
    for (const label of labels) {
      const tab = label.parentElement ? getComputedStyle(label.parentElement) : undefined
      needed += label.getBoundingClientRect().width + (tab ? px(tab.paddingInlineStart) + px(tab.paddingInlineEnd) : 0)
    }
    compact.set(needed > strip.getBoundingClientRect().width)
  }
  // Also when a tab comes or goes, and when the font's own metrics arrive. Before the frame is drawn.
  const sizes = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure)

  return {
    compact,
    strip: {
      attach: (element) => {
        strip = element as HTMLElement
        sizes?.observe(element)
        measure()
        return () => {
          strip = undefined
          sizes?.unobserve(element)
        }
      },
    },
    label: {
      attach: (element) => {
        labels.add(element as HTMLElement)
        sizes?.observe(element)
        measure()
        return () => {
          labels.delete(element as HTMLElement)
          sizes?.unobserve(element)
          measure()
        }
      },
    },
  }
}
