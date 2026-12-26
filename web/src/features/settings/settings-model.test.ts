import { signal } from "@inline/reactive"
import { createManualClock } from "@inline/ui"
import type { SettingsPage } from "@inline/view"
import { describe, expect, it } from "vitest"
import { REVEAL_HIGHLIGHT_MS, SettingsModel } from "./settings-model"

/** The shell's part: choosing a page goes to its address, which comes back as the destination's page. */
const setup = (initial?: SettingsPage, narrow = false) => {
  const clock = createManualClock()
  const navigations: SettingsPage[] = []
  const page = signal(initial)
  const model = new SettingsModel({
    page,
    narrow: signal(narrow),
    clock,
    platform: "mac",
    onShowList: () => page.set(undefined),
    onNavigate: (next) => {
      navigations.push(next)
      page.set(next)
    },
  })
  return { model, clock, navigations, page }
}

/** A row element as the model sees it: scrolls, and holds one focusable control. */
const fakeRow = () => {
  const log: string[] = []
  const control = { focus: () => log.push("focus") }
  const element = {
    scrollIntoView: () => log.push("scroll"),
    querySelector: () => control,
  }
  return { element: element as unknown as HTMLElement, log }
}

describe("SettingsModel: the page on screen", () => {
  it("is General for /settings, or the list in one column", () => {
    expect(setup(undefined).model.current.peek()).toBe("general")
    expect(setup(undefined, true).model.current.peek()).toBeUndefined()
    expect(setup("appearance", true).model.current.peek()).toBe("appearance")
  })

  it("is the default one for a page only the Mac has", () => {
    expect(setup("connectors").model.current.peek()).toBe("general")
    expect(setup("connectors", true).model.current.peek()).toBeUndefined()
  })

  it("follows the address, and goes nowhere for the page already there", () => {
    const { model, navigations, page } = setup("appearance")
    page.set("data")
    expect(model.current.peek()).toBe("data")
    model.openPage("data")
    expect(navigations).toEqual([])
    model.openPage("bots")
    expect(navigations).toEqual(["bots"])
    expect(model.current.peek()).toBe("bots")
  })
})

describe("SettingsModel: search and reveal", () => {
  it("searches as the query changes and activates the first result", () => {
    const { model } = setup("general")
    model.setQuery("spell")
    expect(model.searching.peek()).toBe(true)
    expect(model.results.peek().map((result) => result.id)).toEqual(["checkSpelling"])
    expect(model.resultList.activeId.peek()).toBe("checkSpelling")
    model.setQuery("   ")
    expect(model.searching.peek()).toBe(false)
    expect(model.results.peek()).toEqual([])
  })

  it("Enter reveals a row on another page once its page renders", () => {
    const { model, clock, navigations } = setup("appearance")
    model.setQuery("send")
    expect(model.handleSearchKey({ key: "Enter", shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })).toBe(true)
    expect(navigations).toEqual(["general"])
    const row = fakeRow()
    model.row("sendMessages").attach(row.element)
    expect(row.log).toEqual([])
    clock.advance(0)
    expect(row.log).toEqual(["scroll", "focus"])
    expect(model.isHighlighted("sendMessages").peek()).toBe(true)
    clock.advance(REVEAL_HIGHLIGHT_MS)
    expect(model.isHighlighted("sendMessages").peek()).toBe(false)
  })

  it("reveals a row on the current page without navigating", () => {
    const { model, clock, navigations } = setup("general")
    const row = fakeRow()
    model.row("checkSpelling").attach(row.element)
    model.reveal("checkSpelling")
    clock.advance(0)
    expect(navigations).toEqual([])
    expect(row.log).toEqual(["scroll"])
  })

  it("arrows move through the results and Escape clears the query", () => {
    const { model } = setup("general")
    model.setQuery("badge")
    expect(model.resultList.activeId.peek()).toBe("unreadBadgeStyle")
    const key = (name: string) => model.handleSearchKey({ key: name, shiftKey: false, altKey: false, ctrlKey: false, metaKey: false })
    expect(key("ArrowDown")).toBe(true)
    expect(model.resultList.activeId.peek()).toBe("appBadge")
    expect(key("a")).toBe(false)
    expect(key("Escape")).toBe(true)
    expect(model.query.peek()).toBe("")
    // With no query, Escape is left to the app.
    expect(key("Escape")).toBe(false)
  })

  it("a clicked result reveals it", () => {
    const { model, navigations } = setup("general")
    model.setQuery("theme")
    model.resultList.handleKeyDown({ key: "Enter" })
    expect(navigations).toEqual(["appearance"])
  })

  it("ignores unknown rows", () => {
    const { model, navigations } = setup("general")
    model.reveal("nope")
    expect(navigations).toEqual([])
  })

  it("a later reveal moves the highlight", () => {
    const { model, clock } = setup("general")
    const a = fakeRow()
    const b = fakeRow()
    model.row("checkSpelling").attach(a.element)
    model.row("sendMessages").attach(b.element)
    model.reveal("checkSpelling")
    clock.advance(0)
    model.reveal("sendMessages")
    clock.advance(0)
    expect(model.isHighlighted("checkSpelling").peek()).toBe(false)
    expect(model.isHighlighted("sendMessages").peek()).toBe(true)
  })

  it("dispose cancels pending work", () => {
    const { model, clock } = setup("general")
    const row = fakeRow()
    model.row("checkSpelling").attach(row.element)
    model.reveal("checkSpelling")
    model.dispose()
    clock.advance(10_000)
    expect(row.log).toEqual([])
    expect(clock.pending()).toBe(0)
  })
})
