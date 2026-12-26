// @vitest-environment happy-dom
/**
 * The palette over the quick search lab's real wiring (session, sources,
 * keyboard): it lists results on open, the field drives the query through
 * input events, rows keep their elements across keystrokes, and the arrows
 * move the active row without running a component. No untracked-read
 * reports from Solid.
 */
import { createRenderCounter, mount, update, type Mounted, type RenderCounter } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QuickSearchLab } from "../../lab/quicksearch/lab-model"
import { QuickSearchPalette } from "./QuickSearchPalette"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

let mounted: Mounted | undefined
let lab: QuickSearchLab | undefined
let counter: RenderCounter | undefined
let reports: string[] = []

beforeEach(() => {
  reports = []
  const record = (...args: unknown[]) => void reports.push(args.map(String).join(" "))
  vi.spyOn(console, "warn").mockImplementation(record)
  vi.spyOn(console, "error").mockImplementation(record)
})

afterEach(() => {
  mounted?.unmount()
  mounted = undefined
  counter?.dispose()
  lab?.dispose()
  lab = undefined
  vi.restoreAllMocks()
  expect(reports).toEqual([])
})

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20))
    update(() => {})
  }
}

const options = () => Array.from(mounted!.container.querySelectorAll<HTMLElement>("[role=option]"))
const active = () => options().filter((option) => option.className.includes("rowActive"))

describe("QuickSearchPalette", () => {
  it("shows a person's letter when their photo cannot be shown", async () => {
    lab = new QuickSearchLab({ toggleTheme: () => {} })
    const wiring = lab.quickSearch
    vi.spyOn(wiring, "photo").mockReturnValue({ photoUrl: "https://example.com/gone.png", photoTransparent: false })
    mounted = mount(() => <QuickSearchPalette quickSearch={wiring} />)
    update(() => wiring.open())
    await settle()
    const photo = mounted.container.querySelector("[role=option] img")!
    const icon = photo.closest<HTMLElement>("[aria-hidden]")!
    update(() => photo.dispatchEvent(new Event("error")))
    expect(icon.querySelector("img")).toBeNull()
    expect(icon.textContent).toMatch(/^\S$/)
  })

  it("lists results on open, filters from the field, and moves the active row with the arrows", async () => {
    lab = new QuickSearchLab({ toggleTheme: () => {} })
    const wiring = lab.quickSearch
    mounted = mount(() => <QuickSearchPalette quickSearch={wiring} />)
    expect(options()).toHaveLength(0)
    update(() => wiring.open())
    await settle()
    expect(options().length).toBeGreaterThan(1)
    expect(active()).toHaveLength(1)

    const input = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Search"]')!
    update(() => {
      input.value = "a"
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    await settle()
    const rows = options()
    expect(rows.length).toBeGreaterThan(1)
    const [first, second] = rows
    expect(active()).toEqual([first])

    counter = createRenderCounter()
    update(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })))
    expect(active()).toEqual([second])
    expect(options()[0]).toBe(first)
    expect(counter.total()).toBe(0)
  })
})
