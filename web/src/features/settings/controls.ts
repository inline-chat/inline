/** A switch bound to a setting's signal. Framework-free. */

import { effect, type Dispose, type ReadSignal } from "@inline/reactive"
import { ToggleController } from "@inline/ui"

/**
 * A kit `ToggleController` (role `switch`) that shows `source` and writes
 * through `set`. A change from elsewhere (another tab, the core) moves the
 * switch; a write the store refuses springs back.
 */
export class BoundToggle {
  readonly toggle: ToggleController
  readonly #stop: Dispose

  constructor(source: ReadSignal<boolean>, set: (on: boolean) => void, options: { readonly disabled?: boolean } = {}) {
    this.toggle = new ToggleController({
      pressed: source.peek(),
      disabled: options.disabled ?? false,
      onChange: (on) => {
        // The setting changed by itself, and the switch follows: nothing to write.
        if (source.peek() === on) return
        set(on)
        const actual = source.peek()
        if (actual !== on) this.toggle.setPressed(actual)
      },
    })
    this.#stop = effect(() => {
      this.toggle.setPressed(source.get())
    })
  }

  dispose(): void {
    this.#stop()
  }
}
