/**
 * What `SettingsView` needs from the shell, built once each time Settings opens:
 *
 * - `page` and going to another: beside the list a page takes the last one's
 *   place, so Back leaves Settings however many were looked at; in one column
 *   the list is the page before it, so Back goes there first.
 * - `deviceName`: comes with the sign-in flows' chunk, which is not in the
 *   initial bundle. If that cannot load it is "This browser".
 * - `shortcuts`: the registry's reference for this platform.
 *
 * Framework-free; `SettingsBody.tsx` creates it with `createModel`.
 */

import { computed, signal, type ReadSignal } from "@inline/reactive"
import {
  buildShortcutReference,
  navigationCommandIds,
  type CommandRegistry,
  type OS,
  type SettingsPage,
  type ShortcutReference,
  type Workspace,
} from "@inline/view"

export type SettingsPaneOptions = {
  readonly workspace: Pick<Workspace, "open" | "replace" | "backEntries" | "focusedDestination">
  readonly narrow: ReadSignal<boolean>
  /** This device's name; loads the sign-in flows' chunk. */
  readonly deviceName: () => Promise<string>
  readonly registry: CommandRegistry
  readonly platform: OS
}

/** What Settings says when the device's name could not be worked out. */
export const FALLBACK_DEVICE_NAME = "This browser"

export class SettingsPaneModel {
  /** Undefined at `/settings`. */
  readonly page: ReadSignal<SettingsPage | undefined>
  /** Undefined until it is known. */
  readonly deviceName: ReadSignal<string | undefined>
  readonly shortcuts: ShortcutReference
  readonly #options: SettingsPaneOptions

  constructor(options: SettingsPaneOptions) {
    this.#options = options
    this.page = computed(() => {
      const destination = options.workspace.focusedDestination.get()
      return destination.kind === "settings" ? destination.page : undefined
    })
    const name = signal<string | undefined>(undefined)
    this.deviceName = name
    this.shortcuts = buildShortcutReference(options.registry, options.platform)
    options.deviceName().then(
      (known) => name.set(known),
      () => name.set(FALLBACK_DEVICE_NAME),
    )
  }

  openPage(page: SettingsPage): void {
    const { workspace, narrow } = this.#options
    if (narrow.peek() && this.page.peek() === undefined) workspace.open({ kind: "settings", page })
    else workspace.replace({ kind: "settings", page })
  }

  /** From a page back to the list, in one column. */
  showList(): void {
    const { workspace, registry } = this.#options
    const before = workspace.backEntries(undefined, 1)[0]?.destination
    // The Back command keeps the browser's history in step.
    if (before?.kind === "settings" && before.page === undefined && registry.run(navigationCommandIds.back)) return
    workspace.replace({ kind: "settings" })
  }
}
