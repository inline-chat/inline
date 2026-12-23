// @vitest-environment happy-dom
/**
 * Randomized check of the Solid bridge: seeded sequences of writes, batches,
 * mounts, unmounts and visibility toggles over a small graph of signals and
 * computeds. After every step each mounted view must show exactly what our
 * graph says now (`peek`), and once everything is unmounted no mirror may be
 * left behind. A failure prints its seed and step; replay it with SEED=n.
 */
import { Show } from "solid-js"
import { afterEach, describe, expect, it } from "vitest"
import { batch, computed, signal, type ReadSignal, type Signal } from "../signals"
import { createModel, liveMirrors } from "./index"
import { mount, update, type Mounted } from "./testing"

const random = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type View = {
  readonly sources: readonly ReadSignal<number>[]
  readonly visible: Signal<boolean>
  readonly mounted: Mounted
  /** Reads its sources through a model's computed instead of in the JSX. */
  readonly viaModel: boolean
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

let views: View[] = []

afterEach(() => {
  for (const view of views) view.mounted.unmount()
  views = []
})

const run = async (seed: number, steps: number) => {
  const next = random(seed)
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!
  const sample = <T,>(items: readonly T[]): T[] => items.filter(() => next() < 0.4)

  const signals = Array.from({ length: 6 }, (_, i) => signal(i))
  const sources: ReadSignal<number>[] = [...signals]
  // Computeds over random signals, and one over another computed.
  for (let i = 0; i < 4; i++) {
    const inputs = sample(signals)
    sources.push(computed(() => inputs.reduce((sum, s) => sum + s.get(), i * 100)))
  }
  const last = sources[sources.length - 1]!
  sources.push(computed(() => last.get() * 2))

  const mountView = () => {
    const reads = sample(sources)
    const visible = signal(next() < 0.8)
    const viaModel = next() < 0.3
    function Plain() {
      return <span data-view="">{reads.map((s) => s.get()).join(",")}</span>
    }
    function Modelled() {
      const model = createModel(() => ({ text: computed(() => reads.map((s) => s.get()).join(",")) }))
      return <span data-view="">{model.text.get()}</span>
    }
    const mounted = mount(() => (
      <Show when={visible.get()}>
        <Show when={viaModel} fallback={<Plain />}>
          <Modelled />
        </Show>
      </Show>
    ))
    views.push({ sources: reads, visible, mounted, viaModel })
  }

  const check = (step: string) => {
    for (const view of views) {
      const expected = view.visible.peek() ? view.sources.map((s) => s.peek()).join(",") : ""
      const shown = view.mounted.container.querySelector("[data-view]")?.textContent ?? ""
      expect(shown, `seed ${seed}, ${step} (${view.viaModel ? "model" : "plain"} view)`).toBe(expected)
    }
  }

  for (let i = 0; i < 4; i++) mountView()
  check("after the first mounts")
  for (let step = 0; step < steps; step++) {
    const roll = next()
    let label: string
    if (roll < 0.45) {
      const target = pick(signals)
      const value = Math.floor(next() * 50)
      label = `set to ${value}`
      update(() => target.set(value))
    } else if (roll < 0.65) {
      const targets = sample(signals)
      label = `batch of ${targets.length}`
      update(() => batch(() => targets.forEach((target) => target.set(Math.floor(next() * 50)))))
    } else if (roll < 0.8 && views.length > 0) {
      const view = pick(views)
      label = "toggle"
      update(() => view.visible.set(!view.visible.peek()))
    } else if (roll < 0.9) {
      label = "mount"
      mountView()
    } else if (views.length > 0) {
      const index = Math.floor(next() * views.length)
      label = "unmount"
      views[index]!.mounted.unmount()
      views.splice(index, 1)
    } else {
      label = "idle"
    }
    // Mirrors are released a microtask after their last reader goes; let some steps cross it.
    if (next() < 0.2) await settle()
    check(`step ${step}: ${label}`)
  }
  for (const view of views) view.mounted.unmount()
  views = []
  await settle()
  expect(liveMirrors(), `seed ${seed}: mirrors left after unmounting everything`).toBe(0)
}

describe("the Solid bridge under random sequences", () => {
  const only = Number((globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.SEED)
  const seeds = Number.isFinite(only) && only > 0 ? [only] : Array.from({ length: 40 }, (_, i) => 1000 + i)
  // 3,200 steps: 3 s in Chrome on GitHub, close to the 5 s default on a slow day.
  it(`views match the graph after every step, and nothing leaks (${seeds.length} seeds)`, async () => {
    for (const seed of seeds) await run(seed, 80)
  }, 30_000)
})
