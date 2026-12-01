/**
 * The render-budget harness (web/docs/reactivity.md, "Render budget tests").
 *
 * In Solid a component runs once; an update re-runs only the bindings that
 * read what changed. So a budget has two parts: which components ran
 * (`countRender`, called at the top of a component body: it costs one null
 * check without a counter installed, so real components keep the call), and
 * how many DOM changes an update made (`mount(...).mutations`).
 */

import { flush } from "solid-js"
import { render, type JSX } from "@solidjs/web"
import "../index"

export interface RenderCounter {
  /** Runs of `name` since the counter was installed or last reset. */
  count(name: string): number
  /** Runs of every name that starts with `prefix`. */
  countPrefix(prefix: string): number
  /** All counts, for a readable failure message. */
  counts(): Record<string, number>
  total(): number
  reset(): void
  /** Uninstall. Further runs are not counted. */
  dispose(): void
}

let active: Map<string, number> | null = null

/** Record one run of `name`. Call it at the top of a component's body. */
export function countRender(name: string): void {
  if (active === null) return
  active.set(name, (active.get(name) ?? 0) + 1)
}

/** Install a counter; the previous one, if any, stops counting. */
export function createRenderCounter(): RenderCounter {
  const counts = new Map<string, number>()
  active = counts
  return {
    count: (name) => counts.get(name) ?? 0,
    countPrefix: (prefix) => {
      let total = 0
      for (const [name, value] of counts) if (name.startsWith(prefix)) total += value
      return total
    },
    counts: () => Object.fromEntries(counts),
    total: () => {
      let total = 0
      for (const value of counts.values()) total += value
      return total
    },
    reset: () => counts.clear(),
    dispose: () => {
      if (active === counts) active = null
    },
  }
}

export interface Mounted {
  readonly container: HTMLElement
  /**
   * DOM changes since mount or the last call: each added or removed node,
   * changed attribute and changed text counts once.
   */
  mutations(): number
  unmount(): void
}

/** Mount into a fresh container and settle. Needs a DOM (happy-dom in Vitest). */
export function mount(view: () => JSX.Element): Mounted {
  const container = document.createElement("div")
  document.body.append(container)
  const dispose = render(view, container)
  flush()
  let seen = 0
  const tally = (records: MutationRecord[]) => {
    for (const record of records) seen += record.type === "childList" ? record.addedNodes.length + record.removedNodes.length : 1
  }
  const observer = new MutationObserver(tally)
  observer.observe(container, { subtree: true, childList: true, attributes: true, characterData: true })
  const count = () => {
    tally(observer.takeRecords())
    const total = seen
    seen = 0
    return total
  }
  return {
    container,
    mutations: count,
    unmount: () => {
      observer.disconnect()
      dispose()
      container.remove()
    },
  }
}

/** Run `fn`, then apply every view update it caused before returning. */
export function update(fn: () => void): void {
  fn()
  flush()
}
