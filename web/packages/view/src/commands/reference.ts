/**
 * The shortcut reference, generated from the registry as plain data and
 * grouped by category. The settings page reads this instead of keeping its
 * own list.
 */

import type { OS } from "./platform"
import { commandCategories, type CommandCategory, type CommandRegistry } from "./registry"
import { comboId, formatCombo } from "./shortcut"

export type ShortcutReferenceKey = {
  /** Canonical, for matching: `Ctrl+Alt+Shift+Meta+k`. */
  readonly combo: string
  /** For display on this OS: `⌘K`, `Ctrl+K`. */
  readonly display: string
}

export type ShortcutReferenceCommand = {
  readonly id: string
  readonly title: string
  readonly scope: string
  /** Empty when the command has no shortcut on this OS. */
  readonly keys: readonly ShortcutReferenceKey[]
}

export type ShortcutReferenceCategory = {
  readonly category: CommandCategory
  readonly title: string
  readonly commands: readonly ShortcutReferenceCommand[]
}

export type ShortcutReference = {
  readonly os: OS
  readonly categories: readonly ShortcutReferenceCategory[]
}

const categoryOrder = Object.keys(commandCategories) as CommandCategory[]

export const buildShortcutReference = (registry: CommandRegistry, os: OS): ShortcutReference => {
  const groups = new Map<CommandCategory, ShortcutReferenceCommand[]>()
  for (const command of registry.commands.peek()) {
    const keys = command.shortcutsFor(os).map((combo) => ({ combo: comboId(combo), display: formatCombo(combo, os) }))
    const list = groups.get(command.category) ?? []
    list.push({ id: command.id, title: command.title, scope: command.scope, keys })
    groups.set(command.category, list)
  }
  const categories = categoryOrder
    .filter((category) => groups.has(category))
    .map((category) => ({ category, title: commandCategories[category], commands: groups.get(category) ?? [] }))
  return { os, categories }
}
