/**
 * Mounts a view for a test. A component runs once and an update re-runs only
 * the bindings that read what changed, so `mutations` says what an update
 * touched on the page.
 */

import { flush } from "solid-js"
import { render, type JSX } from "@solidjs/web"
import "../index"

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
