// @vitest-environment happy-dom
/** The quick reactions at the top of a message's menu, over the real menu and emoji services. */
import { signal } from "@inline/reactive"
import { mount, update, type Mounted } from "@inline/reactive/solid/testing"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createEmojiEngine } from "../emoji/engine"
import { createEmojiServices } from "../emoji/services"
import { createEmojiSupport } from "../emoji/support"
import { memoryKeyValueStore } from "../emoji/usage"
import { MessageActionsController, REACTION_CHIP_ATTRIBUTE, type MessageAction } from "./actions"
import { MessageActionsMenu } from "./RowActions"

const engine = createEmojiEngine()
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
  document.body.replaceChildren()
  vi.restoreAllMocks()
  expect(reports).toEqual([])
})

const action = (id: string, extra: Partial<MessageAction> = {}): MessageAction => ({ id, label: id, group: "a", enabled: true, run: () => {}, ...extra })

const setup = (actions: readonly MessageAction[] = [action("reply"), action("react"), action("delete", { group: "b" })], notes: readonly string[] = []) => {
  const did: string[] = []
  const services = createEmojiServices({
    store: memoryKeyValueStore(),
    now: () => 0,
    importEngine: () => Promise.resolve(engine),
    support: createEmojiSupport({ probe: () => () => true, schedule: () => {} }),
  })
  const controller = new MessageActionsController({
    actionsFor: () => actions,
    notes: () => notes,
    reactionEntries: () => [{ type: "item", id: "2", label: "Theo" }],
    quickReactions: {
      services,
      describe: () => ({ messageText: "Shipped 🚢", mine: ["❤️"] }),
      choose: (rowId, emoji) => did.push(`${rowId} ${emoji} open:${controller.contextMenu.menu.isOpen.peek()}`),
      more: (rowId) => did.push(`${rowId} more`),
    },
  })
  const row = document.body.appendChild(document.createElement("div"))
  row.setAttribute("data-message-row", "7:1")
  row.tabIndex = -1
  mounted = mount(() => <MessageActionsMenu controller={controller} />)
  const open = (keyboard = false) => update(() => controller.openMenu("7:1", { x: 0, y: 0, width: 1, height: 1 }, { keyboard }))
  const group = () => document.querySelector("[role=group]")
  const buttons = () => Array.from(group()?.querySelectorAll<HTMLElement>("button") ?? [])
  const named = (label: string) => buttons().find((button) => button.getAttribute("aria-label") === label)!
  const key = (name: string) => {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })
    update(() => document.activeElement!.dispatchEvent(event))
    return document.activeElement?.getAttribute("aria-label")
  }
  const items = () => controller.contextMenu.menu.entries.peek().map((entry) => entry.id)
  return { controller, services, did, row, open, group, buttons, named, key, items }
}

it("are the picker's, the message's own first, in place of Add Reaction", () => {
  const s = setup()
  s.open()
  expect(s.named("React with 🚢")).toBe(s.buttons()[0])
  expect(s.buttons().at(-1)!.getAttribute("aria-label")).toBe("More reactions")
  expect(s.named("React with ❤️").getAttribute("aria-checked")).toBe("true")
  expect(s.buttons()[0]!.getAttribute("aria-checked")).toBe("false")
  expect(s.items()).toEqual(["reply", "separator-1", "delete"])
})

it("leave the last lines to what is known of the message, which a reaction's own menu does not have", () => {
  const s = setup(undefined, ["Edited Nov 17, 2026, 3:07 PM"])
  s.open()
  expect(s.controller.contextMenu.menu.entries.peek().slice(-2)).toMatchObject([
    { type: "item", id: "delete" },
    { type: "note", label: "Edited Nov 17, 2026, 3:07 PM" },
  ])
  const note = document.getElementById(document.querySelector("[role=menu]")!.getAttribute("aria-describedby")!)
  expect(note?.textContent).toBe("Edited Nov 17, 2026, 3:07 PM")
  update(() => s.controller.contextMenu.menu.close())
  const chip = s.row.appendChild(document.createElement("button"))
  chip.setAttribute(REACTION_CHIP_ATTRIBUTE, "👍")
  const stop = s.controller.list.attach(document.body)
  update(() => chip.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })))
  expect(s.items()).toEqual(["2"])
  stop()
})

it("react, or take the reaction back, once the menu is closed; only a new one counts as a pick", () => {
  const s = setup()
  s.open()
  update(() => s.buttons()[0]!.click())
  expect(s.did).toEqual(["7:1 🚢 open:false"])
  expect([...s.services.usage.reactionCounts()]).toEqual([["🚢", 1]])
  s.open()
  update(() => s.named("React with ❤️").click())
  s.open()
  update(() => s.buttons().at(-1)!.click())
  expect(s.did.slice(1)).toEqual(["7:1 ❤️ open:false", "7:1 more"])
  expect([...s.services.usage.reactionCounts()]).toEqual([["🚢", 1]])
})

it("are reached with Up from the first item, and left with Down", () => {
  const s = setup()
  s.row.focus()
  s.open(true)
  expect(document.activeElement?.getAttribute("aria-label")).toBe("reply")
  expect(s.key("ArrowUp")).toBe("React with 🚢")
  expect(s.controller.contextMenu.menu.highlightedId.peek()).toBeNull()
  expect(s.key("ArrowLeft")).toBe("React with 🚢")
  expect(s.key("ArrowUp")).toBe("React with 🚢")
  const second = s.key("ArrowRight")
  expect(second).toBe(s.buttons()[1]!.getAttribute("aria-label"))
  expect(s.key("End")).toBe("More reactions")
  expect(s.key("Home")).toBe("React with 🚢")
  expect(s.key("ArrowDown")).toBe("reply")
  s.key("ArrowUp")
  s.key("Enter")
  expect(s.did).toEqual(["7:1 🚢 open:false"])
  expect(document.activeElement).toBe(s.row)
})

it("are not on a reaction's own menu, nor where a message can't be reacted to", () => {
  const s = setup()
  const chip = s.row.appendChild(document.createElement("button"))
  chip.setAttribute(REACTION_CHIP_ATTRIBUTE, "👍")
  const stop = s.controller.list.attach(document.body)
  update(() => chip.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })))
  expect(s.items()).toEqual(["2"])
  expect(s.group()).toBeNull()
  stop()
  mounted?.unmount()
  const none = setup([action("reply"), action("react", { enabled: false })])
  none.open()
  expect(none.items()).toEqual(["reply", "react"])
  expect(none.group()).toBeNull()
})

it("are of the message the menu is open for, also when it can be reacted to only later", () => {
  const sent = signal(true)
  const did: string[] = []
  const controller = new MessageActionsController({
    actionsFor: () => [action("reply"), action("react", { enabled: sent.get() })],
    quickReactions: {
      services: setup().services,
      describe: (rowId) => ({ messageText: rowId === "7:1" ? "Shipped 🚢" : "Landed 🛬" }),
      choose: (rowId, emoji) => did.push(`${rowId} ${emoji}`),
      more: () => {},
    },
  })
  mounted?.unmount()
  mounted = mount(() => <MessageActionsMenu controller={controller} />)
  const open = (rowId: string) => update(() => controller.openMenu(rowId, { x: 0, y: 0, width: 1, height: 1 }))
  const first = () => document.querySelector<HTMLElement>("[role=group] button")
  open("7:1")
  expect(first()?.getAttribute("aria-label")).toBe("React with 🚢")
  update(() => controller.contextMenu.menu.close())
  // Still on its way out, and sent while the menu is open.
  sent.set(false)
  open("7:2")
  expect(first()).toBeNull()
  update(() => sent.set(true))
  expect(first()?.getAttribute("aria-label")).toBe("React with 🛬")
  update(() => first()!.click())
  expect(did).toEqual(["7:2 🛬"])
})
