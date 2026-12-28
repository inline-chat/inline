// @vitest-environment happy-dom
/** Where focus is after a message's menu closes. */
import { afterEach, describe, expect, it } from "vitest"
import { MESSAGE_ROW_ATTRIBUTE, MessageActionsController, REACTION_CHIP_ATTRIBUTE } from "./actions"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  document.body.replaceChildren()
})

const setup = () => {
  const element = (tag: string, into: Element) => into.appendChild(document.createElement(tag))
  const composer = element("div", document.body)
  composer.tabIndex = 0
  const list = element("div", document.body)
  list.tabIndex = 0
  const row = element("div", list)
  row.setAttribute(MESSAGE_ROW_ATTRIBUTE, "7:1")
  row.tabIndex = -1
  const text = element("p", row)
  const controller = new MessageActionsController({
    actionsFor: () => [{ id: "copy", label: "Copy Text", enabled: true, run: () => {} }],
    reactionEntries: (_rowId, emoji) => (emoji === "👍" ? [{ type: "item", id: "2", label: "Theo" }] : []),
  })
  const menu = controller.contextMenu
  const content = element("div", document.body)
  cleanup.push(controller.list.attach(list) as () => void, menu.content.attach(content) as () => void, () => controller.dispose())
  /** A press as the browser makes it: unless prevented, focus moves to the list. */
  const press = (init: MouseEventInit) => {
    text.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", ...init }))
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true, ...init })
    text.dispatchEvent(down)
    if (!down.defaultPrevented) list.focus()
    return down
  }
  const rightClick = () => {
    press({ button: 2 })
    text.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  }
  /** "More Actions" on the row, clicked with the mouse (it leaves focus alone). */
  const more = row.appendChild(document.createElement("button"))
  const clickMore = () => {
    more.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse" }))
    controller.openMenu("7:1", { x: 10, y: 10, width: 24, height: 24 }, { button: more })
  }
  return { composer, list, row, controller, menu: menu.menu, press, rightClick, clickMore }
}

describe("focus after a message menu", () => {
  it("returns to the composer from a menu opened with the mouse, closed or used", () => {
    const t = setup()
    t.composer.focus()
    t.rightClick()
    expect(t.menu.isOpen.peek()).toBe(true)
    t.menu.close()
    expect(document.activeElement).toBe(t.composer)
    t.rightClick()
    t.menu.activate("copy")
    expect(document.activeElement).toBe(t.composer)
  })

  it("leaves the main button alone, so dragging selects text", () => {
    const t = setup()
    t.composer.focus()
    expect(t.press({ button: 0 }).defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(t.list)
  })

  it("returns to the focused message from a menu opened with the keyboard", () => {
    const t = setup()
    t.row.focus()
    t.row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }))
    expect(t.menu.isOpen.peek()).toBe(true)
    t.menu.close()
    expect(document.activeElement).toBe(t.row)
  })

  it("More Actions again closes the menu it opened, and focus returns to the composer", () => {
    const t = setup()
    t.composer.focus()
    t.clickMore()
    expect(t.menu.isOpen.peek()).toBe(true)
    expect(t.controller.menuRowId.peek()).toBe("7:1")
    t.clickMore()
    expect(t.menu.isOpen.peek()).toBe(false)
    expect(t.controller.menuRowId.peek()).toBeNull()
    expect(document.activeElement).toBe(t.composer)
    // From a secondary click it is not that button's menu: the button opens it.
    t.rightClick()
    t.clickMore()
    expect(t.menu.isOpen.peek()).toBe(true)
  })
})

describe("the menu on a reaction chip", () => {
  it("lists who reacted, and the row's own actions elsewhere or when nobody is known", () => {
    const t = setup()
    const ids = () => t.menu.entries.peek().map((entry) => entry.id)
    const chip = t.row.appendChild(document.createElement("button"))
    const secondaryClick = (element: Element) => {
      element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: 2 }))
      element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
    }
    chip.setAttribute(REACTION_CHIP_ATTRIBUTE, "👍")
    secondaryClick(chip)
    expect(ids()).toEqual(["2"])
    t.clickMore()
    expect(ids()).toEqual(["copy"])
    chip.setAttribute(REACTION_CHIP_ATTRIBUTE, "🎉")
    secondaryClick(chip)
    expect(ids()).toEqual(["copy"])
    t.rightClick()
    expect(ids()).toEqual(["copy"])
  })
})
