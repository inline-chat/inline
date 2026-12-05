// @vitest-environment happy-dom
import { createSignal, flush, Show, untrack } from "solid-js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { computed, effect, signal, untracked } from "../signals"
import { attach, attachCurrent, createDerivedModel, createModel, liveMirrors } from "./index"
import { mount, update, type Mounted } from "./testing"

let mounted: Mounted | undefined

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
})

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

describe("reading signals in views", () => {
  it("renders the current value and updates on change", () => {
    const count = signal(1)
    const double = computed(() => count.get() * 2)
    mounted = mount(() => (
      <span>
        {count.get()}:{double.get()}
      </span>
    ))
    expect(mounted.container.textContent).toBe("1:2")
    update(() => count.set(5))
    expect(mounted.container.textContent).toBe("5:10")
  })

  it("stops observing after unmount", async () => {
    const value = signal(0)
    let runs = 0
    const watched = computed(() => {
      runs += 1
      return value.get()
    })
    const view = mount(() => <span>{watched.get()}</span>)
    view.unmount()
    await settle()
    expect(liveMirrors()).toBe(0)
    const before = runs
    value.set(1)
    expect(runs).toBe(before)
  })

  it("does not subscribe a view to what a computed reads, only to the computed", () => {
    const a = signal(1)
    const sum = computed(() => a.get() + 1)
    mounted = mount(() => <span>{sum.get()}</span>)
    expect(liveMirrors()).toBe(1)
  })

  it("a read inside untracked does not subscribe the view", () => {
    const value = signal("a")
    mounted = mount(() => <span>{untracked(() => value.get())}</span>)
    update(() => value.set("b"))
    expect(mounted.container.textContent).toBe("a")
  })

  it("keeps listening after a signal changes while a view is being created inside one of our effects", () => {
    const outer = signal(0)
    const value = signal("a")
    let views = 0
    // A render started from inside our effect, as a router or an imperative mount can.
    const stop = effect(() => {
      outer.get()
      views += 1
    })
    mounted = mount(() => <span>{value.get()}</span>)
    update(() => outer.set(1))
    update(() => value.set("b"))
    expect(mounted.container.textContent).toBe("b")
    expect(views).toBe(2)
    stop()
  })
})

describe("reads that freeze", () => {
  const warnings = () => {
    const seen: string[] = []
    const spy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => void seen.push(String(args[0])))
    return { seen, restore: () => spy.mockRestore() }
  }

  it("warns, as Solid does for its own signals, when a component reads a signal into a constant", () => {
    const title = signal("Launch")
    const log = warnings()
    function Frozen() {
      const text = title.get()
      return <h1>{text}</h1>
    }
    mounted = mount(() => <Frozen />)
    log.restore()
    expect(log.seen.some((line) => line.includes("STRICT_READ_UNTRACKED") && line.includes("<Frozen>"))).toBe(true)
  })

  it("stays quiet for reads in JSX, in untrack, in createModel's factory and in event handlers", () => {
    const title = signal("Launch")
    const log = warnings()
    function Fine() {
      const model = createModel(() => ({ start: title.get() }))
      const once = untrack(() => title.get())
      return (
        <button type="button" onClick={() => title.get()}>
          {title.get()} {model.start} {once}
        </button>
      )
    }
    mounted = mount(() => <Fine />)
    mounted.container.querySelector("button")!.click()
    log.restore()
    expect(log.seen.filter((line) => line.includes("STRICT_READ_UNTRACKED"))).toEqual([])
  })
})

describe("createModel", () => {
  class Model {
    readonly count = signal(0)
    readonly doubled = computed(() => this.count.get() * 2)
    effectRuns = 0
    disposed = 0
    constructor() {
      effect(() => {
        this.count.get()
        this.effectRuns += 1
      })
    }
    dispose() {
      this.disposed += 1
    }
  }

  it("creates the model while the component is created and disposes it with its effects", () => {
    let model: Model | undefined
    function View() {
      model = createModel(() => new Model())
      return <span>{model.doubled.get()}</span>
    }
    const view = mount(() => <View />)
    expect(view.container.textContent).toBe("0")
    update(() => model!.count.set(2))
    expect(view.container.textContent).toBe("4")
    const runs = model!.effectRuns
    view.unmount()
    expect(model!.disposed).toBe(1)
    model!.count.set(3)
    expect(model!.effectRuns).toBe(runs)
  })

  it("reads props once: a model that must follow a prop uses createDerivedModel", () => {
    const [id, setId] = createSignal(1)
    const built: number[] = []
    const disposed: number[] = []
    function View(props: { id: number }) {
      const model = createDerivedModel(() => {
        const own = props.id
        built.push(own)
        return { id: own, dispose: () => disposed.push(own) }
      })
      return <span>{model().id}</span>
    }
    mounted = mount(() => <View id={id()} />)
    expect(mounted.container.textContent).toBe("1")
    setId(2)
    flush()
    expect(mounted.container.textContent).toBe("2")
    expect(built).toEqual([1, 2])
    expect(disposed).toEqual([1])
  })

  it("does not rebuild a derived model when a signal it read changes", () => {
    const source = signal(1)
    let builds = 0
    function View() {
      const model = createDerivedModel(() => {
        builds += 1
        return { start: source.get() }
      })
      return <span>{model().start}</span>
    }
    mounted = mount(() => <View />)
    update(() => source.set(2))
    expect(builds).toBe(1)
  })
})

describe("attach", () => {
  it("attaches the element once it is in the document and runs the cleanup when its owner goes", () => {
    const [shown, setShown] = createSignal(true)
    const events: string[] = []
    const controller = {
      attach(element: HTMLElement) {
        events.push(`attach ${element.isConnected}`)
        return () => events.push("detach")
      },
    }
    mounted = mount(() => (
      <Show when={shown()}>
        <div ref={attach(controller)} />
      </Show>
    ))
    expect(events).toEqual(["attach true"])
    setShown(false)
    flush()
    expect(events).toEqual(["attach true", "detach"])
  })

  it("attaches once: signals the controller reads while attaching do not re-run it", () => {
    const value = signal(0)
    let attaches = 0
    mounted = mount(() => (
      <div
        ref={attach(() => {
          attaches += 1
          value.get()
        })}
      />
    ))
    update(() => value.set(1))
    expect(attaches).toBe(1)
    expect(liveMirrors()).toBe(0)
  })

  it("accepts a function and a missing controller", () => {
    const seen: string[] = []
    mounted = mount(() => (
      <>
        <b ref={attach((element: HTMLElement) => void seen.push(element.tagName))} />
        <i ref={attach(null)} />
      </>
    ))
    expect(seen).toEqual(["B"])
  })
})

describe("attachCurrent", () => {
  const recorder = (events: string[], name: string) => ({
    attach(element: HTMLElement) {
      events.push(`${name} attach ${element.isConnected}`)
      return () => events.push(`${name} detach`)
    },
  })

  it("hands the same element to the next controller when it changes, without remounting", () => {
    const events: string[] = []
    const first = recorder(events, "first")
    const second = recorder(events, "second")
    const current = signal<typeof first | undefined>(first)
    let creations = 0
    function Box() {
      creations += 1
      return <span ref={attachCurrent(() => current.get())} />
    }
    mounted = mount(() => <Box />)
    const element = mounted.container.querySelector("span")
    expect(events).toEqual(["first attach true"])
    update(() => current.set(second))
    expect(events).toEqual(["first attach true", "first detach", "second attach true"])
    update(() => current.set(undefined))
    expect(events.at(-1)).toBe("second detach")
    expect(mounted.container.querySelector("span")).toBe(element)
    expect(creations).toBe(1)
    mounted.unmount()
    mounted = undefined
    expect(events.at(-1)).toBe("second detach")
  })

  it("does not re-attach for signals the controller reads while attaching", () => {
    const value = signal(0)
    let attaches = 0
    const controller = signal({ attach: () => void (attaches += 1, value.get()) })
    mounted = mount(() => <i ref={attachCurrent(() => controller.get())} />)
    update(() => value.set(1))
    expect(attaches).toBe(1)
  })
})
