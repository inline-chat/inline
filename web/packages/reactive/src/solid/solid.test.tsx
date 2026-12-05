// @vitest-environment happy-dom
import { flush, Show } from "solid-js"
import { render } from "@solidjs/web"
import { afterEach, describe, expect, it } from "vitest"
import { signal } from "../signals"
import "./index"

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  document.body.innerHTML = ""
})
const mount = (view: () => unknown) => {
  const root = document.createElement("div")
  document.body.append(root)
  dispose = render(view as never, root)
  return root
}

describe("Solid 2 over @inline/reactive", () => {
  it("idiomatic: .get() in JSX updates the one text node; the component never re-runs", () => {
    const title = signal("Launch")
    let runs = 0
    function Title() {
      runs++
      return <h1>{title.get()}</h1>
    }
    const root = mount(() => <Title />)
    title.set("Launch plan")
    flush()
    expect(root.textContent).toBe("Launch plan")
    expect(runs).toBe(1)
  })

  it("mistake: destructured props are read once and go stale", () => {
    const title = signal("a")
    function Title({ text }: { text: string }) {
      return <h1>{text}</h1>
    }
    const root = mount(() => <Title text={title.get()} />)
    title.set("b")
    flush()
    expect(root.textContent).toBe("a")
  })

  it("mistake: an early return in the component body is evaluated once", () => {
    const visible = signal(false)
    function Panel() {
      if (!visible.get()) return null
      return <p>shown</p>
    }
    const root = mount(() => <Panel />)
    visible.set(true)
    flush()
    expect(root.textContent).toBe("")
  })

  it("the fix for both is the ordinary Solid form", () => {
    const visible = signal(false)
    const root = mount(() => (
      <Show when={visible.get()}>
        <p>shown</p>
      </Show>
    ))
    visible.set(true)
    flush()
    expect(root.textContent).toBe("shown")
  })

  it("mistake: a boolean aria attribute renders as present or absent, not true/false (TypeScript rejects it)", () => {
    const selected = signal(false)
    // @ts-expect-error ARIA states take "true" or "false"; a boolean renders as presence.
    const root = mount(() => <div aria-selected={selected.get()} />)
    expect(root.firstElementChild!.getAttribute("aria-selected")).toBeNull()
    selected.set(true)
    flush()
    expect(root.firstElementChild!.getAttribute("aria-selected")).toBe("")
  })

  it("a mirror is released when nothing in Solid reads the signal any more", () => {
    const shown = signal(true)
    const count = signal(1)
    const root = mount(() => (
      <Show when={shown.get()}>
        <span>{count.get()}</span>
      </Show>
    ))
    count.set(2)
    flush()
    expect(root.textContent).toBe("2")
    shown.set(false)
    flush()
    count.set(3)
    flush()
    expect(root.textContent).toBe("")
  })
})
