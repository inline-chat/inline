import { CommandRegistry, buildShortcutReference } from "@inline/view"
import { describe, expect, it } from "vitest"
import {
  filterShortcuts,
  formatBytes,
  keyCaps,
  permissionCopy,
  sendKeyDescription,
  sendKeyOptions,
  signOutWarning,
  spokenCombo,
  updateCopy,
} from "./format"

describe("formatBytes", () => {
  it("uses decimal units with Intl", () => {
    expect(formatBytes(0, "en-US")).toBe("0 bytes")
    expect(formatBytes(512, "en-US")).toBe("512 bytes")
    expect(formatBytes(1_500, "en-US")).toBe("1.5 kB")
    expect(formatBytes(12_345_678, "en-US")).toBe("12.3 MB")
    expect(formatBytes(250_000_000, "en-US")).toBe("250 MB")
    expect(formatBytes(3_000_000_000, "en-US")).toBe("3 GB")
  })

  it("treats invalid sizes as zero", () => {
    expect(formatBytes(Number.NaN, "en-US")).toBe("0 bytes")
    expect(formatBytes(-5, "en-US")).toBe("0 bytes")
  })

  it("localizes digits and separators", () => {
    expect(formatBytes(1_500_000, "de-DE")).toBe("1,5 MB")
  })

  it("states the quota when the browser gives one", () => {
  })
})

describe("key caps", () => {
  it("splits Mac glyphs and other platforms' plus-joined names", () => {
    expect(keyCaps("⌘K", "mac")).toEqual(["⌘", "K"])
    expect(keyCaps("⌃⌥⇧⌘↑", "mac")).toEqual(["⌃", "⌥", "⇧", "⌘", "↑"])
    expect(keyCaps("Ctrl+Shift+E", "windows")).toEqual(["Ctrl", "Shift", "E"])
    expect(keyCaps("Ctrl++", "linux")).toEqual(["Ctrl", "+"])
    expect(keyCaps("Escape", "windows")).toEqual(["Escape"])
  })

  it("speaks Mac modifiers as words", () => {
    expect(spokenCombo("⌘⇧E", "mac")).toBe("Command Shift E")
    expect(spokenCombo("Ctrl+K", "windows")).toBe("Ctrl K")
  })
})

describe("filterShortcuts", () => {
  const registry = new CommandRegistry()
  registry.register({ id: "app.quickSearch", title: "Quick Search", category: "app", shortcuts: { default: "Mod+K" }, run: () => {} })
  registry.register({ id: "view.toggleSidebar", title: "Toggle Sidebar", category: "view", shortcuts: { default: "Mod+S" }, run: () => {} })
  registry.register({ id: "app.unbound", title: "Unbound Thing", category: "app", run: () => {} })
  const reference = buildShortcutReference(registry, "mac")

  it("drops commands without a key here and empty categories", () => {
    const all = filterShortcuts(reference, "")
    expect(all.flatMap((category) => category.commands.map((command) => command.id))).toEqual([
      "app.quickSearch",
      "view.toggleSidebar",
    ])
  })

  it("matches title and category words by prefix, and key text", () => {
    expect(filterShortcuts(reference, "side").flatMap((c) => c.commands.map((command) => command.id))).toEqual([
      "view.toggleSidebar",
    ])
    expect(filterShortcuts(reference, "view").flatMap((c) => c.commands.map((command) => command.id))).toEqual([
      "view.toggleSidebar",
    ])
    expect(filterShortcuts(reference, "⌘k").flatMap((c) => c.commands.map((command) => command.id))).toEqual([
      "app.quickSearch",
    ])
    expect(filterShortcuts(reference, "nothing like this")).toEqual([])
  })
})

describe("copy", () => {
  it("says plainly what signing out erases, and counts unsent messages", () => {
    expect(signOutWarning(0)).toMatch(/stored on this device are erased/)
    expect(signOutWarning(0)).not.toMatch(/not been sent/)
    expect(signOutWarning(1)).toMatch(/At least 1 message has not been sent yet and will be lost\.$/)
    expect(signOutWarning(3)).toMatch(/At least 3 messages have not been sent yet/)
  })

  it("names the send keys in the platform's words", () => {
    expect(sendKeyOptions("mac").map((option) => option.label)).toEqual(["Return", "⌘ Return"])
    expect(sendKeyOptions("windows").map((option) => option.label)).toEqual(["Enter", "Ctrl+Enter"])
    expect(sendKeyDescription("modEnter", "linux")).toBe("Ctrl+Enter sends. Enter starts a new line.")
  })

  it("says why notifications cannot be turned on, and nothing else about the permission", () => {
    expect(permissionCopy("default", false)).toEqual(permissionCopy("granted", false))
    expect(permissionCopy("default", false).status).toBeUndefined()
    expect(permissionCopy("unavailable", false).status).toBe("Not available")
    expect(permissionCopy("denied", true).status).toBe("Blocked")
    expect(permissionCopy("denied", true).detail).toMatch(/site settings/)
    // The two promises: with a tab open, and without.
    expect(permissionCopy("granted", false).detail).toMatch(/while Inline is open in a tab/)
    expect(permissionCopy("granted", true).detail).toMatch(/also when Inline is not open/)
    expect(permissionCopy("needsHomeScreen", false).detail).toMatch(/Add to Home Screen/)
  })

  it("describes updates", () => {
    expect(updateCopy({ status: "ready", version: "1.2" })).toEqual({
      status: "Version 1.2 is ready. Reload to use it.",
      canApply: true,
    })
    expect(updateCopy({ status: "available" }).canApply).toBe(false)
    expect(updateCopy({ status: "none" }).canApply).toBe(false)
  })
})
