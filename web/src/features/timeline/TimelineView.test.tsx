// @vitest-environment happy-dom
/**
 * Render budgets for the timeline view over a stub surface (signals only; the
 * controller's own behavior is covered by `@inline/timeline` and
 * `surface.test.ts`). In Solid a component runs once, so an update must run
 * no timeline component except the rows it creates.
 */
import { computed, signal } from "@inline/reactive"
import { countRender, createRenderCounter, mount, update, type Mounted, type RenderCounter } from "@inline/reactive/solid/testing"
import type { ItemKey } from "@inline/timeline"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { NewerEdge, OlderEdge } from "./chrome"
import type { TimelineSurface } from "./surface"
import { TimelineView, type RenderTimelineItem } from "./TimelineView"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

type StubItem = { key: ItemKey; kind: "message"; text: string }

const item = (id: number, text = `message ${id}`) => ({ key: `m${id}`, kind: "message", text }) as StubItem

const stubSurface = (initial: StubItem[]) => {
  const items = signal<readonly StubItem[]>(initial)
  const flashing = signal<{ key: ItemKey; seq: number } | null>(null)
  const keys = computed(() => items.get().map((entry) => entry.key), {
    equals: (a, b) => a.length === b.length && a.every((key, index) => key === b[index]),
  })
  const itemSignals = new Map<ItemKey, ReturnType<typeof computed<StubItem | undefined>>>()
  const flashSignals = new Map<ItemKey, ReturnType<typeof computed<number>>>()
  const surface = {
    controller: {
      hidden: signal(false),
      spinner: signal(false),
      latestButton: signal({ visible: false, count: 0 }),
      jumpToLatest: () => {},
    },
    keys,
    item: (key: ItemKey) => {
      let cached = itemSignals.get(key)
      if (!cached) {
        cached = computed(() => items.get().find((entry) => entry.key === key))
        itemSignals.set(key, cached)
      }
      return cached
    },
    flash: (key: ItemKey) => {
      let cached = flashSignals.get(key)
      if (!cached) {
        cached = computed(() => (flashing.get()?.key === key ? flashing.get()!.seq : 0))
        flashSignals.set(key, cached)
      }
      return cached
    },
    olderEdge: signal<OlderEdge>("idle" as OlderEdge),
    newerEdge: signal<NewerEdge>("none" as NewerEdge),
    empty: signal(false),
    loadingFirst: signal(false),
    failed: signal(false),
    root: () => () => {},
    container: () => () => {},
    subscribe: () => () => {},
  }
  return { surface: surface as unknown as TimelineSurface, items, flashing }
}

function Row(props: { item: StubItem }) {
  countRender("row")
  return <p data-row="">{props.item.text}</p>
}

const renderItem: RenderTimelineItem = (current) => <Row item={current() as unknown as StubItem} />

let stub: ReturnType<typeof stubSurface>
let counter: RenderCounter
let mounted: Mounted
let reports: string[] = []

const texts = () => [...mounted.container.querySelectorAll("[data-row]")].map((element) => element.textContent)

beforeEach(() => {
  reports = []
  const record = (...args: unknown[]) => void reports.push(args.map(String).join(" "))
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
  stub = stubSurface([item(1), item(2), item(3)])
  counter = createRenderCounter()
  mounted = mount(() => <TimelineView surface={stub.surface} renderItem={renderItem} />)
  expect(texts()).toEqual(["message 1", "message 2", "message 3"])
  expect(counter.count("timeline:row")).toBe(3)
  counter.reset()
  mounted.mutations()
})

afterEach(() => {
  mounted.unmount()
  counter.dispose()
  vi.restoreAllMocks()
  // No untracked-read or other reports from Solid.
  expect(reports).toEqual([])
})

describe("TimelineView", () => {
  it("offers Try Again in the reserve of the end whose page never came, and asks for that end", () => {
    const asked: string[] = []
    mounted.unmount()
    mounted = mount(() => <TimelineView surface={stub.surface} renderItem={renderItem} onRetry={(range) => void asked.push(range)} />)
    const button = () => [...mounted.container.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Try Again")
    const edges = stub.surface as unknown as { olderEdge: { set(value: OlderEdge): void }; newerEdge: { set(value: NewerEdge): void } }
    expect(button()).toBeUndefined()

    update(() => edges.olderEdge.set("failed"))
    expect(mounted.container.textContent).toContain("Couldn't load older messages")
    update(() => button()!.click())
    update(() => edges.olderEdge.set("loading"))
    expect(button()).toBeUndefined()
    update(() => edges.olderEdge.set("more"))

    update(() => edges.newerEdge.set("failed"))
    expect(mounted.container.textContent).toContain("Couldn't load newer messages")
    update(() => button()!.click())
    expect(asked).toEqual(["older", "newer"])
  })

  it("a new item for one row updates that row in place and runs no component", () => {
    const row = mounted.container.querySelector('[data-timeline-key="m2"]')
    update(() => stub.items.set([item(1), item(2, "edited"), item(3)]))
    expect(texts()).toEqual(["message 1", "edited", "message 3"])
    expect(mounted.container.querySelector('[data-timeline-key="m2"]')).toBe(row)
    expect(counter.total()).toBe(0)
    expect(mounted.mutations()).toBe(1)
  })

  it("appending creates the new row alone", () => {
    update(() => stub.items.set([...stub.items.peek(), item(4)]))
    expect(texts()).toEqual(["message 1", "message 2", "message 3", "message 4"])
    expect(counter.counts()).toEqual({ "timeline:row": 1, row: 1 })
  })

  it("prepending creates the new row alone and keeps the others' elements", () => {
    const first = mounted.container.querySelector('[data-timeline-key="m1"]')
    update(() => stub.items.set([item(0), ...stub.items.peek()]))
    expect(texts()[0]).toBe("message 0")
    expect(mounted.container.querySelector('[data-timeline-key="m1"]')).toBe(first)
    expect(counter.counts()).toEqual({ "timeline:row": 1, row: 1 })
  })

  it("each flash of a row starts a new flash element behind its content", () => {
    const row = () => mounted.container.querySelector('[data-timeline-key="m2"]')!
    update(() => stub.flashing.set({ key: "m2", seq: 1 }))
    const flash = row().querySelector("[data-timeline-flash]")
    expect(flash).not.toBeNull()
    update(() => stub.flashing.set({ key: "m2", seq: 2 }))
    expect(row().querySelector("[data-timeline-flash]")).not.toBe(flash)
    update(() => stub.flashing.set(null))
    expect(row().querySelector("[data-timeline-flash]")).toBeNull()
    expect(counter.total()).toBe(0)
  })

  it("a new renderItem creates every row's content again and keeps the rows' elements", () => {
    const renderOther: RenderTimelineItem = (current) => <p data-row="">{`other ${(current() as unknown as StubItem).text}`}</p>
    const render = signal<RenderTimelineItem>(renderItem)
    mounted.unmount()
    mounted = mount(() => <TimelineView surface={stub.surface} renderItem={render.get()} />)
    const first = mounted.container.querySelector('[data-timeline-key="m1"]')
    counter.reset()
    update(() => render.set(renderOther))
    expect(texts()).toEqual(["other message 1", "other message 2", "other message 3"])
    expect(mounted.container.querySelector('[data-timeline-key="m1"]')).toBe(first)
    expect(counter.total()).toBe(0)
  })

  it("a message that cannot be drawn says so in its place, and the other rows go on", () => {
    vi.stubGlobal("reportError", () => {})
    mounted.unmount()
    mounted = mount(() => (
      <TimelineView
        surface={stub.surface}
        renderItem={(current) => {
          const text = () => {
            const value = (current() as unknown as StubItem).text
            if (value === "broken") throw new Error("cannot draw")
            return value
          }
          return <p data-row="">{text()}</p>
        }}
      />
    ))
    const rows = () => [...mounted.container.querySelectorAll("[data-timeline-key]")].map((element) => element.textContent)
    // On an update, and when the row is created.
    update(() => stub.items.set([item(1, "broken"), item(2), item(3), item(4, "broken")]))
    expect(rows()).toEqual(["This message can't be shown.", "message 2", "message 3", "This message can't be shown."])
    update(() => stub.items.set([item(1, "broken"), item(2, "edited"), item(3), item(4, "broken"), item(5)]))
    expect(rows()).toEqual(["This message can't be shown.", "edited", "message 3", "This message can't be shown.", "message 5"])
    update(() => stub.items.set([item(1, "mended"), item(2, "edited"), item(3), item(4, "mended")]))
    expect(rows()).toEqual(["mended", "edited", "message 3", "mended"])
    vi.unstubAllGlobals()
  })
})
