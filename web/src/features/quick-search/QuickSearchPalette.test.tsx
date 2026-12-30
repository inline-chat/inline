// @vitest-environment happy-dom
/**
 * The palette over the quick search lab's real wiring (session, sources,
 * keyboard): it lists results on open, the field drives the query through
 * input events, rows keep their elements across keystrokes, and the arrows
 * move the active row without running a component. No untracked-read
 * reports from Solid.
 */
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QuickSearchLab } from "./testing/lab-model"
import { QuickSearchPalette } from "./QuickSearchPalette"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

let mounted: Mounted | undefined
let lab: QuickSearchLab | undefined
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

    update(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })))
    expect(active()).toEqual([second])
    expect(options()[0]).toBe(first)
  })

  const opened = async () => {
    lab = new QuickSearchLab({ toggleTheme: () => {} })
    const wiring = lab.quickSearch
    mounted = mount(() => <QuickSearchPalette quickSearch={wiring} />)
    update(() => wiring.open())
    await settle()
    const input = mounted.container.querySelector<HTMLInputElement>('input[aria-label="Search"]')!
    const fire = (event: Event) => {
      update(() => input.dispatchEvent(event))
      return event
    }
    return { model: wiring.model, input, fire }
  }

  it("Cancel closes it", async () => {
    lab = new QuickSearchLab({ toggleTheme: () => {} })
    const wiring = lab.quickSearch
    mounted = mount(() => <QuickSearchPalette quickSearch={wiring} />)
    update(() => wiring.open())
    await settle()
    const cancel = Array.from(mounted.container.querySelectorAll("button")).find((button) => button.textContent === "Cancel")!
    update(() => cancel.click())
    expect(wiring.isOpen.peek()).toBe(false)
  })

  it("waits for an input method's word: no search for half of it, and its keys move and open nothing", async () => {
    const { model, input, fire } = await opened()
    fire(new CompositionEvent("compositionstart", { bubbles: true }))
    input.value = "a"
    fire(new InputEvent("input", { bubbles: true, isComposing: true }))
    fire(new InputEvent("input", { bubbles: true }))
    expect(model.query.peek()).toBe("")
    const before = active()
    // Some browsers say nothing of the composition on the key itself.
    for (const key of ["ArrowDown", "Enter"]) {
      expect(fire(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })).defaultPrevented).toBe(false)
    }
    expect(active()).toEqual(before)
    expect(model.isOpen.peek()).toBe(true)
    fire(new CompositionEvent("compositionend", { bubbles: true }))
    expect(model.query.peek()).toBe("a")
  })

  it("says that nothing was found, and that messages were searched on this device when they were", async () => {
    const { model } = await opened()
    // No space on screen: no Create row for what nothing matches.
    const status = async (query: string) => {
      update(() => model.setQuery(query))
      await vi.waitFor(async () => {
        await settle()
        expect(model.isLoading.peek()).toBe(false)
      })
      expect(options()).toHaveLength(0)
      return [...mounted!.container.querySelector("[role=status]")!.children].map((line) => line.textContent)
    }
    expect(await status("zzqxzzqx")).toEqual(["No results", "Only messages on this device were searched"])
    expect(await status("ж")).toEqual(["No results"])
  })

  it("says under what it found that only messages on this device were searched, once they were", async () => {
    const { model } = await opened()
    const says = async (query: string) => {
      update(() => model.setQuery(query))
      await vi.waitFor(async () => {
        await settle()
        expect(model.isLoading.peek()).toBe(false)
      })
      expect(options().length).toBeGreaterThan(0)
      return mounted!.container.textContent!.includes("Only messages on this device were searched")
    }
    expect(await says("")).toBe(false)
    expect(await says("la")).toBe(true)
  })

  it("brings the active row into view when the arrows take it past the edge", async () => {
    const { fire } = await opened()
    const list = mounted!.container.querySelector<HTMLElement>("[role=listbox]")!
    const scroller = list.parentElement!
    // Rows of 40 px under a window 60 px high (no layout here).
    const box = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 0 }) as DOMRect
    scroller.getBoundingClientRect = () => box(0, 60)
    options().forEach((option, index) => (option.getBoundingClientRect = () => box(index * 40 - scroller.scrollTop, 40)))
    const inView = () => {
      const { top, bottom } = active()[0]!.getBoundingClientRect()
      return top >= 0 && bottom <= 60
    }
    for (let i = 0; i < 2; i++) {
      fire(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))
      await settle()
    }
    expect(scroller.scrollTop).toBeGreaterThan(0)
    expect(inView()).toBe(true)
  })
})
