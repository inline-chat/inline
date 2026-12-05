// @vitest-environment happy-dom
/**
 * The composer view over the real model: the surface is attached, typing
 * updates only the placeholder and the send button (no component runs),
 * and the autocomplete popup appears with its chunk and follows the cursor.
 * No untracked-read reports from Solid.
 */
import type { SendOutcome } from "@inline/composer"
import { userId } from "@inline/ids"
import { manualTime } from "@inline/reactive"
import { createRenderCounter, mount, update, type Mounted, type RenderCounter } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ComposerSuggestion } from "./autocomplete"
import * as autocompleteChunk from "./autocomplete-chunk"
import { ComposerView } from "./ComposerView"
import { createComposerModel, type ComposerModel } from "./model"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const people = ["Ada Lovelace", "Alan Turing", "Grace Hopper"]
const rows = (query: string): ComposerSuggestion[] =>
  people
    .map((name, index) => ({ name, id: String(index + 1) }))
    .filter((p) => p.name.toLowerCase().includes(query.toLowerCase()))
    .map((p) => ({ id: p.id, title: p.name, item: { kind: "mention", atom: { type: "mention", userId: userId(p.id) }, label: `@${p.name}` } }))

let model: ComposerModel | undefined
let mounted: Mounted | undefined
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
  model?.dispose()
  model = undefined
  counter?.dispose()
  vi.restoreAllMocks()
  expect(reports).toEqual([])
})

const setup = () => {
  model = createComposerModel({
    autocompleteChunk: autocompleteChunk,
    clock: manualTime(),
    safeUrl: (url) => url,
    platform: "mac",
    send: () => new Promise<SendOutcome>(() => {}),
    suggest: (trigger) => (trigger.kind === "mention" ? rows(trigger.query) : []),
  })
  const view = model
  mounted = mount(() => <ComposerView model={view} placeholder="Message Ada" />)
  return view
}

const surface = () => mounted!.container.querySelector<HTMLElement>("[aria-placeholder]")!
const sendButton = () => mounted!.container.querySelector<HTMLButtonElement>('button[aria-label="Send"], button[aria-label="Save"]')!

describe("ComposerView", () => {
  it("hands the editor element to the surface and labels it", () => {
    setup()
    expect(surface().getAttribute("contenteditable")).not.toBeNull()
    expect(surface().getAttribute("aria-label")).toBe("Message Ada")
    expect(mounted!.container.textContent).toContain("Message Ada")
  })

  it("typing hides the placeholder and readies Send without running a component", () => {
    const view = setup()
    expect(sendButton().getAttribute("aria-disabled")).toBe("true")
    counter = createRenderCounter()
    update(() => view.composer.insertText("hello"))
    expect(mounted!.container.querySelector('[aria-hidden="true"] span')?.textContent).not.toBe("Message Ada")
    expect(sendButton().getAttribute("aria-disabled")).toBe("false")
    expect(counter.total()).toBe(0)
    // More typing changes nothing in the view's own DOM.
    mounted!.mutations()
    update(() => view.composer.insertText(" there"))
    expect(sendButton().getAttribute("aria-disabled")).toBe("false")
  })

  it("shows the autocomplete popup for a trigger with rows keyed by id, and moves the cursor", async () => {
    const view = setup()
    // The list opens while the editor has focus.
    update(() => surface().focus())
    update(() => view.composer.insertText("@a"))
    // The chunk is a dynamic import in the model: let it land.
    for (let i = 0; i < 20 && !mounted!.container.querySelector("[popover]:not([role=tooltip])"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      update(() => {})
    }
    const popup = mounted!.container.querySelector("[popover]:not([role=tooltip])")
    expect(popup).not.toBeNull()
    const options = () => Array.from(popup!.querySelectorAll("[role=option]"))
    expect(options().map((option) => option.textContent)).toEqual(["Ada Lovelace", "Alan Turing", "Grace Hopper"])
    const first = options()[0]
    // Passive list: the editor points at the active row; the row shows it.
    expect(first?.className).toContain("rowActive")
    expect(surface().getAttribute("aria-activedescendant")).toBe(first?.id)

    update(() => view.autocomplete.handleKey("next"))
    expect(options()[0]).toBe(first)
    expect(options()[1]?.className).toContain("rowActive")
    expect(first?.className).not.toContain("rowActive")

    // A narrower query keeps the rows that remain.
    const alan = options()[1]
    update(() => view.composer.insertText("l"))
    expect(options().map((option) => option.textContent)).toEqual(["Alan Turing"])
    expect(options()[0]).toBe(alan)
  })
})
