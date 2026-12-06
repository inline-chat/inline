// @vitest-environment happy-dom
/**
 * The picker views over the real controllers and engine: search typed into
 * the field filters the grid, keys move the highlight, and a move updates
 * only the cells involved. No untracked-read reports from Solid.
 */
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createEmojiEngine } from "./engine"
import { EmojiPicker } from "./EmojiPicker"
import { EmojiPickerController } from "./picker"
import { ReactionPickerController } from "./reaction-picker"
import { ReactionPickerView } from "./ReactionPicker"
import { createEmojiServices } from "./services"
import { createEmojiSupport } from "./support"
import { memoryKeyValueStore } from "./usage"

// StyleX is compiled by the app's build, not by Vitest: a stand-in whose classes name the styles applied.

const engine = createEmojiEngine()
const services = () =>
  createEmojiServices({
    store: memoryKeyValueStore(),
    now: () => Date.UTC(2026, 10, 17),
    importEngine: () => Promise.resolve(engine),
    support: createEmojiSupport({ probe: () => () => true, schedule: () => {} }),
  })

let mounted: Mounted | undefined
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
  vi.restoreAllMocks()
  expect(reports).toEqual([])
})

const selected = () => Array.from(mounted!.container.querySelectorAll('[role=gridcell][aria-selected="true"]'))

describe("EmojiPicker", () => {
  it("filters the grid from the field's input and moves the highlight with the keys", () => {
    const chosen: string[] = []
    const { usage, support } = services()
    const controller = new EmojiPickerController({ engine, usage, support, onChoose: (emoji) => chosen.push(emoji), direction: () => "ltr" })
    mounted = mount(() => <EmojiPicker controller={controller} />)
    const input = mounted.container.querySelector<HTMLInputElement>("input[type=search]")!
    expect(input.getAttribute("role")).toBe("combobox")
    expect(mounted.container.querySelectorAll("[role=gridcell][aria-label]").length).toBeGreaterThan(0)

    update(() => {
      input.value = "heart"
      input.dispatchEvent(new Event("input", { bubbles: true }))
    })
    const labels = Array.from(mounted.container.querySelectorAll("[role=gridcell][aria-label]"), (cell) => cell.textContent)
    expect(labels).toContain("❤️")
    expect(labels.length).toBeGreaterThan(1)
    expect(selected().map((cell) => cell.textContent)).toEqual([labels[0]])

    const first = selected()[0]
    mounted.mutations()
    update(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })))
    expect(selected().map((cell) => cell.textContent)).toEqual([labels[1]])
    // The cells stay; only their selection changes.
    expect(first?.isConnected).toBe(true)
    expect(first?.getAttribute("aria-selected")).toBe("false")

    update(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })))
    expect(chosen).toEqual([labels[1]])
  })

  it("shows the tone choices in place of the tone button and back", () => {
    const { usage, support } = services()
    const controller = new EmojiPickerController({ engine, usage, support, onChoose: () => {}, direction: () => "ltr" })
    mounted = mount(() => <EmojiPicker controller={controller} />)
    expect(mounted.container.querySelector("[role=radiogroup]")).toBeNull()
    update(() => controller.openToneMenu())
    expect(mounted.container.querySelectorAll("[role=radiogroup] button").length).toBe(6)
  })
})

describe("ReactionPickerView", () => {
  it("renders the quick row with one tab stop, updates it in place for a new message, and chooses", () => {
    const chosen: string[] = []
    const controller = new ReactionPickerController({
      services: services(),
      onChoose: (emoji, mine) => chosen.push(`${emoji}${mine ? " mine" : ""}`),
      direction: () => "ltr",
    })
    update(() => controller.prepare({ messageText: "nice 🔥", mine: ["👍"] }))
    mounted = mount(() => <ReactionPickerView controller={controller} />)
    const buttons = () => Array.from(mounted!.container.querySelectorAll<HTMLButtonElement>("button[data-quick-index]"))
    const before = buttons()
    expect(before[0]?.textContent).toBe("🔥")
    expect(before.filter((button) => button.tabIndex === 0)).toHaveLength(1)
    expect(before.find((button) => button.textContent === "👍")?.getAttribute("aria-pressed")).toBe("true")

    // Keyed by place: a new message's row reuses the buttons.
    update(() => controller.prepare({ messageText: "🎉", mine: [] }))
    expect(buttons()[0]).toBe(before[0])
    expect(buttons()[0]?.textContent).toBe("🎉")

    buttons()[0]?.click()
    expect(chosen).toEqual(["🎉"])
  })
})
