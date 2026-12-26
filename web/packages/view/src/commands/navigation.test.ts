import { chatId } from "@inline/ids"
import { signal } from "@inline/reactive"
import { describe, expect, test } from "vitest"
import { createMemoryHistory } from "../workspace/history"
import { bindWorkspaceToHistory } from "../workspace/history-binding"
import { Workspace } from "../workspace/workspace"
import { KeyboardDispatcher } from "./keyboard"
import { navigationCommandIds as ids, registerNavigationCommands, type FocusRegion } from "./navigation"
import type { OS } from "./platform"
import { buildShortcutReference } from "./reference"
import { CommandRegistry } from "./registry"
import type { KeyEventLike } from "./shortcut"

const systems: readonly OS[] = ["mac", "windows", "linux"]

const chat = (id: string) => ({ kind: "chat", chatId: chatId(id) }) as const

const setup = (options: { history?: boolean } = {}) => {
  const workspace = new Workspace({ createId: () => "ws", initial: chat("1") })
  const memory = createMemoryHistory("/")
  const binding = options.history ? bindWorkspaceToHistory(workspace, memory) : undefined
  const calls: string[] = []
  const canSelect = signal(true)
  const registry = new CommandRegistry()
  const unregister = registerNavigationCommands(registry, {
    workspace,
    history: binding,
    selectAdjacentChat: (direction) => calls.push(`chat ${direction}`),
    selectAdjacentUnreadChat: (direction) => calls.push(`unread ${direction}`),
    canSelectAdjacentChat: canSelect,
    focusRegion: (region: FocusRegion) => calls.push(`focus ${region}`),
    openQuickSearch: () => calls.push("quickSearch"),
    toggleSidebar: () => calls.push("toggleSidebar"),
  })
  return { workspace, memory, registry, calls, canSelect, unregister }
}

const key = (k: string, code: string, init: Partial<KeyEventLike> = {}): KeyEventLike => ({
  key: k,
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...init,
})

describe("navigation commands", () => {
  test("back and forward act on the focused pane and follow its state", () => {
    const { workspace, registry } = setup()
    expect(registry.isEnabled(ids.back)).toBe(false)
    workspace.open(chat("2"))
    expect(registry.isEnabled(ids.back)).toBe(true)
    expect(registry.run(ids.back)).toBe(true)
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
    expect(registry.isEnabled(ids.back)).toBe(false)
    expect(registry.run(ids.back)).toBe(false)
    expect(registry.run(ids.forward)).toBe(true)
    expect(workspace.focusedDestination.peek()).toEqual(chat("2"))
  })

  test("new thread and new space open their pages", () => {
    const { workspace, registry } = setup()
    registry.run(ids.newThread)
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "newThread" })
    registry.run(ids.createSpace)
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "createSpace" })
  })

  test("with a history binding, back moves the browser too", () => {
    const { workspace, registry, memory } = setup({ history: true })
    workspace.open(chat("2"))
    registry.run(ids.back)
    expect(memory.index()).toBe(0)
    expect(workspace.focusedDestination.peek()).toEqual(chat("1"))
  })

  test("injected handlers run for chat selection, focus, search and sidebar", () => {
    const { registry, calls, canSelect } = setup()
    registry.run(ids.previousChat)
    registry.run(ids.nextChat)
    registry.run(ids.previousUnreadChat)
    registry.run(ids.nextUnreadChat)
    registry.run(ids.focusSidebar)
    registry.run(ids.focusComposer)
    registry.run(ids.quickSearch)
    registry.run(ids.toggleSidebar)
    canSelect.set(false)
    expect(registry.run(ids.nextChat)).toBe(false)
    expect(calls).toEqual(["chat -1", "chat 1", "unread -1", "unread 1", "focus sidebar", "focus composer", "quickSearch", "toggleSidebar"])
  })

  test("settings opens the settings destination by default", () => {
    const { workspace, registry } = setup()
    registry.run(ids.settings)
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "settings" })
  })

  test("close pane is enabled only with more than one pane", () => {
    const { workspace, registry } = setup()
    expect(registry.isEnabled(ids.closePane)).toBe(false)
    workspace.open(chat("2"), { intent: "otherPane" })
    expect(registry.run(ids.closePane)).toBe(true)
    expect(workspace.panes.peek()).toHaveLength(1)
  })

  test("Mac app shortcuts drive the commands through the dispatcher", () => {
    const { workspace, registry, calls } = setup()
    const dispatcher = new KeyboardDispatcher({ registry, platform: "mac" })
    dispatcher.handleKeyDown(key(",", "Comma", { metaKey: true }))
    expect(workspace.focusedDestination.peek()).toEqual({ kind: "settings" })
    const composer = { tagName: "DIV", isContentEditable: true }
    dispatcher.handleKeyDown(key("k", "KeyK", { ctrlKey: true, target: composer }))
    dispatcher.handleKeyDown(key("n", "KeyN", { ctrlKey: true, target: composer }))
    dispatcher.handleKeyDown(key("ArrowDown", "ArrowDown", { altKey: true, repeat: true, target: composer }))
    dispatcher.handleKeyDown(key("k", "KeyK", { metaKey: true, target: composer }))
    dispatcher.handleKeyDown(key("s", "KeyS", { metaKey: true }))
    // Escape focuses the composer only from the message list.
    dispatcher.handleKeyDown(key("Escape", "Escape"))
    dispatcher.setFocusScopes(["timeline"])
    dispatcher.handleKeyDown(key("Escape", "Escape"))
    expect(calls).toEqual(["chat -1", "chat 1", "chat 1", "quickSearch", "toggleSidebar", "focus composer"])
  })

  test("unregister removes them all", () => {
    const { registry, unregister } = setup()
    unregister()
    expect(registry.commands.peek()).toEqual([])
  })
})

describe("shortcuts", () => {
  test.each(systems)("no conflicts within a scope (%s)", (os) => {
    expect(setup().registry.conflicts(os)).toEqual([])
  })

  test("New Thread has a key that works from the composer", () => {
    const composer = { tagName: "DIV", isContentEditable: true }
    const presses = {
      mac: key("N", "KeyN", { ctrlKey: true, shiftKey: true, target: composer }),
      windows: key("n", "KeyN", { altKey: true, target: composer }),
      linux: key("n", "KeyN", { altKey: true, target: composer }),
    }
    for (const os of systems) {
      const { workspace, registry } = setup()
      new KeyboardDispatcher({ registry, platform: os }).handleKeyDown(presses[os])
      expect(workspace.focusedDestination.peek()).toEqual({ kind: "newThread" })
    }
  })

  test("the reference groups commands by category, with the keys as this system writes them", () => {
    const { registry } = setup()
    const keysOf = (os: OS, id: string) =>
      buildShortcutReference(registry, os)
        .categories.flatMap((category) => category.commands)
        .find((command) => command.id === id)
        ?.keys.map((each) => each.display)
    expect(buildShortcutReference(registry, "mac").categories.map((category) => category.title)).toEqual(["Inline", "Navigation", "View", "Window"])
    expect(keysOf("mac", ids.settings)).toEqual(["⌘,"])
    expect(keysOf("mac", ids.newThread)).toEqual(["⌃⇧N"])
    expect(keysOf("mac", ids.previousChat)).toEqual(["⌥↑", "⌃K", "⌃P"])
    expect(keysOf("windows", ids.settings)).toEqual(["Ctrl+,"])
    expect(keysOf("windows", ids.newThread)).toEqual(["Alt+N"])
    // The browser's own.
    for (const os of systems) for (const id of [ids.back, ids.forward, ids.closePane]) expect(keysOf(os, id)).toEqual([])
  })
})

describe("registry", () => {
  test("rejects duplicate IDs and malformed shortcuts at registration", () => {
    const registry = new CommandRegistry()
    registry.register({ id: "a", title: "A", category: "app", run: () => {} })
    expect(() => registry.register({ id: "a", title: "A", category: "app", run: () => {} })).toThrow()
    expect(() =>
      registry.register({ id: "b", title: "B", category: "app", shortcuts: { mac: "Mod+Nope" }, run: () => {} }),
    ).toThrow()
    expect(registry.get("b")).toBeUndefined()
  })

  test("conflicts in one scope are reported", () => {
    const registry = new CommandRegistry()
    registry.register({ id: "a", title: "A", category: "app", shortcuts: { default: "Mod+K" }, run: () => {} })
    registry.register({ id: "b", title: "B", category: "app", shortcuts: { default: "Mod+K" }, run: () => {} })
    registry.register({ id: "c", title: "C", category: "app", scope: "composer", shortcuts: { default: "Mod+K" }, run: () => {} })
    expect(registry.conflicts("mac")).toEqual([
      { comboId: "Meta+k", scope: "global", commandIds: ["a", "b"] },
    ])
  })

  test("the command list is a signal", () => {
    const registry = new CommandRegistry()
    const seen: number[] = []
    seen.push(registry.commands.get().length)
    const dispose = registry.register({ id: "a", title: "A", category: "app", run: () => {} })
    seen.push(registry.commands.get().length)
    dispose()
    seen.push(registry.commands.get().length)
    expect(seen).toEqual([0, 1, 0])
  })
})
