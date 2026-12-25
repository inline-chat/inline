// @vitest-environment happy-dom
/** Where focus is after a message's menu closes. */
import { ContextMenuController, Lazy, type MenuKitCore } from "@inline/ui"
import { afterEach, describe, expect, it } from "vitest"
import { MESSAGE_ROW_ATTRIBUTE, MessageActionsController } from "./actions"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop()
  document.body.replaceChildren()
})

const setup = async () => {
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
    menuKit: new Lazy<MenuKitCore>(async () => ({ ContextMenuController })),
  })
  await controller.warmMenu()
  const menu = controller.contextMenu.controller.peek()!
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
  it("returns to the composer from a menu opened with the mouse, closed or used", async () => {
    const t = await setup()
    t.composer.focus()
    t.rightClick()
    expect(t.menu.isOpen.peek()).toBe(true)
    t.menu.close()
    expect(document.activeElement).toBe(t.composer)
    t.rightClick()
    t.menu.activate("copy")
    expect(document.activeElement).toBe(t.composer)
  })

  it("leaves the main button alone, so dragging selects text", async () => {
    const t = await setup()
    t.composer.focus()
    expect(t.press({ button: 0 }).defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(t.list)
  })

  it("returns to the focused message from a menu opened with the keyboard", async () => {
    const t = await setup()
    t.row.focus()
    t.row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }))
    expect(t.menu.isOpen.peek()).toBe(true)
    t.menu.close()
    expect(document.activeElement).toBe(t.row)
  })

  it("More Actions again closes the menu it opened, and focus returns to the composer", async () => {
    const t = await setup()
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
