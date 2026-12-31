import { expect, it } from "vitest"
import { THEME_IDS, VARIANTS } from "./catalog"
import { contrastRatio, WCAG_AA_BODY_TEXT } from "./color-math"
import { resolveTheme } from "./palette"

const pairs = [
  ["label", "windowBackground"],
  ["label", "sidebarBackground"],
  ["label", "replyPaneBackground"],
  ["secondaryBubbleText", "secondaryBubble"],
  ["selectedText", "selectedContentBackground"],
  ["selectedText", "selectedMenuItem"],
  ["link", "windowBackground"],
] as const

it("body text on every surface passes in every theme", () => {
  for (const theme of THEME_IDS) {
    for (const variant of VARIANTS) {
      const colors = resolveTheme(theme)[variant]
      for (const [text, surface] of pairs) {
        expect(contrastRatio(colors[text], colors[surface]), `${theme} ${variant} ${text} on ${surface}`).toBeGreaterThanOrEqual(WCAG_AA_BODY_TEXT)
      }
    }
  }
})
