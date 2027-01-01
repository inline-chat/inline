import { describe, expect, it } from "vitest"
import {
  DEFAULT_APPEARANCE_SETTINGS,
  LINE_HEIGHT_STEPS,
  lineAdvance,
  lineHeightTitle,
  nextLargerTextSize,
  nextSmallerTextSize,
  parseAppearanceSettings,
  serializeAppearanceSettings,
} from "./settings"

describe("parseAppearanceSettings", () => {
  it("returns the Mac app's defaults for nothing and for garbage", () => {
    for (const input of [undefined, null, "", "{", "[]", 42, true, [], "null", Symbol.iterator]) {
      expect(parseAppearanceSettings(input)).toEqual(DEFAULT_APPEARANCE_SETTINGS)
    }
    expect(DEFAULT_APPEARANCE_SETTINGS).toMatchObject({
      appearance: "system",
      theme: "system",
      textSize: undefined,
      lineHeight: 1.28,
      messageStyle: "bubble",
      sidebarItemSize: undefined,
      unreadBadgeStyle: "dot",
      centeredChats: true,
    })
  })

  it("round-trips through its serialized form", () => {
    const settings = parseAppearanceSettings({
      version: 1,
      appearance: "dark",
      theme: "neon-noir",
      textSize: 17,
      lineHeight: 1.4,
      messageFont: "monospace",
      messageStyle: "minimal",
      sidebarItemSize: "standard",
      unreadBadgeStyle: "numbered",
      centeredChats: false,
    })
    expect(parseAppearanceSettings(serializeAppearanceSettings(settings))).toEqual(settings)
    expect(parseAppearanceSettings(settings)).toEqual(settings)
  })

  it("keeps valid fields when others are broken", () => {
    expect(parseAppearanceSettings({ version: 1, theme: "pink", appearance: 7, textSize: "huge", centeredChats: "no" })).toEqual({
      ...DEFAULT_APPEARANCE_SETTINGS,
      theme: "pink",
    })
  })

  it("keeps bubbles where the message style was never stored, or is not one it knows", () => {
    expect(parseAppearanceSettings({ version: 2, theme: "pink", textSize: 15 })).toMatchObject({ messageStyle: "bubble", theme: "pink", textSize: 15 })
    expect(parseAppearanceSettings({ version: 2, messageStyle: "cards" }).messageStyle).toBe("bubble")
    expect(parseAppearanceSettings({ version: 2, messageStyle: "minimal" }).messageStyle).toBe("minimal")
  })

  it("clamps sizes like ChatTypography and keeps off-step values", () => {
    expect(parseAppearanceSettings({ textSize: 100 }).textSize).toBe(32)
    expect(parseAppearanceSettings({ textSize: 4 }).textSize).toBe(10)
    expect(parseAppearanceSettings({ textSize: 13.5 }).textSize).toBe(13.5)
    expect(parseAppearanceSettings({ textSize: 0 }).textSize).toBeUndefined()
    expect(parseAppearanceSettings({ textSize: -3 }).textSize).toBeUndefined()
    expect(parseAppearanceSettings({ textSize: Number.POSITIVE_INFINITY }).textSize).toBeUndefined()
    expect(parseAppearanceSettings({ lineHeight: 5 }).lineHeight).toBe(2)
    expect(parseAppearanceSettings({ lineHeight: 0.8 }).lineHeight).toBe(1.2)
    expect(parseAppearanceSettings({ lineHeight: 1.35 }).lineHeight).toBe(1.35)
    expect(parseAppearanceSettings({ lineHeight: 0 }).lineHeight).toBe(1.28)
  })

  describe("migration", () => {
    it("reads an unversioned object, and numbers stored as text", () => {
      expect(parseAppearanceSettings({ theme: "pastel", textSize: "15", lineHeight: "1.4" })).toEqual({
        ...DEFAULT_APPEARANCE_SETTINGS,
        theme: "pastel",
        textSize: 15,
        lineHeight: 1.4,
      })
    })

    it("keeps the line spacing somebody had picked before the steps changed", () => {
      const from = (lineSpacing: unknown) => parseAppearanceSettings({ version: 1, lineSpacing }).lineHeight
      expect([1, 1.15, 1.3, 1.5].map(from)).toEqual([1.28, 1.4, 1.55, 1.8])
      // Set by hand, and nothing: as wide as it was, and the default.
      expect([from(1.4), from("1.15"), from(0.8), from(undefined)]).toEqual([1.68, 1.4, 1.28, 1.28])
      // Once the new setting is written it is the one that counts.
      expect(parseAppearanceSettings({ version: 1, lineSpacing: 1.5, lineHeight: 1.2 }).lineHeight).toBe(1.2)
      expect(JSON.parse(serializeAppearanceSettings(parseAppearanceSettings({ lineSpacing: 1.5 })))).not.toHaveProperty("lineSpacing")
    })

    it("reads 13 from version 1, which wrote it unasked, as the device's normal size, and keeps any other", () => {
      const from = (version: number | undefined, textSize: number) => parseAppearanceSettings({ version, textSize }).textSize
      expect([from(1, 13), from(undefined, 13), from(1, 15), from(2, 13)]).toEqual([undefined, undefined, 15, 13])
    })

    it("maps a removed or unknown theme to System, like ThemePreference", () => {
      expect(parseAppearanceSettings({ version: 1, theme: "removed-theme" }).theme).toBe("system")
    })

    it("reads a newer version field by field and writes the current version", () => {
      const parsed = parseAppearanceSettings({ version: 7, theme: "ash", accentOverride: "#ff0000", appearance: "light" })
      expect(parsed).toEqual({ ...DEFAULT_APPEARANCE_SETTINGS, theme: "ash", appearance: "light", version: 2 })
      expect(JSON.parse(serializeAppearanceSettings(parsed))).not.toHaveProperty("accentOverride")
    })

    it("returns a fresh object, never the frozen defaults with edits", () => {
      const parsed = parseAppearanceSettings({ theme: "pink" })
      expect(Object.isFrozen(DEFAULT_APPEARANCE_SETTINGS)).toBe(true)
      expect(parsed).not.toBe(DEFAULT_APPEARANCE_SETTINGS)
    })
  })
})

describe("text size steps", () => {
  it("follow ChatTypography.sizeSteps", () => {
    expect(nextLargerTextSize(13)).toBe(14)
    expect(nextLargerTextSize(18)).toBe(20)
    expect(nextLargerTextSize(28)).toBe(32)
    expect(nextLargerTextSize(32)).toBeUndefined()
    expect(nextSmallerTextSize(10)).toBeUndefined()
    expect(nextSmallerTextSize(20)).toBe(18)
    expect(nextSmallerTextSize(13.5)).toBe(13)
  })

  it("name the line spacing steps as the Mac settings do", () => {
    expect([...LINE_HEIGHT_STEPS, 1.8].map(lineHeightTitle)).toEqual(["Compact", "Standard", "Relaxed", "Spacious", "1.8×"])
  })

  it("put lines whole pixels apart, never closer than the font's own height", () => {
    expect(LINE_HEIGHT_STEPS.map((step) => lineAdvance(13, step))).toEqual([16, 17, 18, 20])
    expect([10, 14, 18, 32].map((size) => lineAdvance(size, 1.28))).toEqual([13, 18, 23, 41])
    expect(lineAdvance(13, 1)).toBe(16)
  })
})
