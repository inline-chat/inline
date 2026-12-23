/**
 * Settings › Message Text: the size, font and line spacing somebody picks
 * reach every message and the composer. The app's tests run without the
 * StyleX compiler, so this reads the styles the views declare.
 */

import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { readStylexStyles } from "../../../packages/ui/src/theme/stylex-source"

const declared = (path: string, name?: string) => readStylexStyles(fileURLToPath(new URL(path, import.meta.url)), name)

const SIZE = "var(--chatText-messageFontSize)"

describe("the message text settings", () => {
  const composer = declared("../composer/ComposerView.tsx")
  it.each([
    ["a message", declared("./MessageRowView.tsx").text],
    ["rich blocks", declared("../content/RichText.tsx", "contentText").body],
    ["the composer", composer.editor],
    ["the composer's placeholder", composer.placeholder],
  ])("reach %s", (_where, style) => {
    expect(style?.fontFamily).toBe("var(--chatText-messageFontFamily)")
    expect(style?.fontSize).toBe(SIZE)
    expect(style?.lineHeight).toContain("var(--chatText-messageLineSpacing)")
  })

  it("scale a message of emoji alone", () => {
    const emoji = declared("./MessageRowView.tsx", "emojiStyles")
    expect([emoji.single?.fontSize, emoji.few?.fontSize, emoji.many?.fontSize]).toEqual([
      "var(--chatText-emojiLarge)",
      "var(--chatText-emojiMedium)",
      "var(--chatText-emojiSmall)",
    ])
  })

  it("keep the proportions of code, headings, tables and captions", () => {
    const parts = {
      ...declared("./MessageRowView.tsx", "text"),
      ...declared("../content/RichText.tsx", "text"),
      ...declared("../content/RichText.tsx", "contentText"),
      ...declared("../content/BlockViews.tsx"),
      ...declared("../content/BlockViews.tsx", "headingSizes"),
      ...declared("../content/AgentCards.tsx"),
      ...declared("../content/FormView.tsx"),
    }
    const sizes = Object.entries(parts).filter(([, style]) => style.fontSize !== undefined)
    expect(sizes.length).toBeGreaterThan(12)
    const fixed = sizes.filter(([, style]) => !/\dem\b/.test(String(style.fontSize)) && !String(style.fontSize).includes(SIZE))
    // Badges: a chip's one word.
    expect(fixed.map(([name]) => name).sort()).toEqual(["chip", "priority", "recommended"])
  })
})
