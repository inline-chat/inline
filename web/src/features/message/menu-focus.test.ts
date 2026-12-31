// @vitest-environment happy-dom
/** Where focus is after a message's menu closes. */
import { afterEach, describe, expect, it } from "vitest"
import { LINK_PREVIEW_ATTRIBUTE, MESSAGE_ROW_ATTRIBUTE, MessageActionsController, REACTION_CHIP_ATTRIBUTE } from "./actions"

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
  const near: string[] = []
  const controller = new MessageActionsController({
    actionsFor: () => [{ id: "copy", label: "Copy Text", enabled: true, run: () => {} }],
    onPreviewNear: (rowId) => near.push(rowId),
    previewEntries: (_rowId, key) => (key === "preview:7" ? [{ type: "item", id: "openLink", label: "Open Link" }] : []),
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
  return { composer, list, row, controller, near, menu: menu.menu, press, rightClick, clickMore }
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

describe("the menu a finger opens", () => {
  it("brings no buttons beside the message, as a mouse's does", () => {
    const t = setup()
    const active = t.controller.isActive("7:1")
    t.rightClick()
    expect(active.peek()).toBe(true)
    t.menu.close()
    const { firstElementChild: text } = t.row
    text!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch" }))
    text!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
    expect(t.menu.isOpen.peek()).toBe(true)
    expect(active.peek()).toBe(false)
  })
})

describe("the menu on a link preview", () => {
  const card = (t: ReturnType<typeof setup>, attributes: Record<string, string>) => {
    const link = t.row.appendChild(document.createElement("a"))
    link.href = "https://example.com/"
    for (const [name, value] of Object.entries(attributes)) link.setAttribute(name, value)
    return link.appendChild(document.createElement("span"))
  }
  const secondaryClick = (element: Element) => {
    const events = [
      new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "mouse", button: 2 }),
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 2 }),
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }),
    ]
    for (const event of events) element.dispatchEvent(event)
    return events
  }

  it("is the preview's own, while another link keeps the browser's", () => {
    const t = setup()
    const ids = () => t.menu.entries.peek().map((entry) => entry.id)
    const [, press, request] = secondaryClick(card(t, { [LINK_PREVIEW_ATTRIBUTE]: "preview:7" }))
    expect(ids()).toEqual(["openLink"])
    expect([press!.defaultPrevented, request!.defaultPrevented]).toEqual([true, true])
    t.clickMore()
    expect(ids()).toEqual(["copy"])
    t.menu.close()
    expect(secondaryClick(card(t, {}))[2]!.defaultPrevented).toBe(false)
    expect(t.menu.isOpen.peek()).toBe(false)
  })

  it("hears of the pointer or focus on it before it opens", () => {
    const t = setup()
    const over = (element: Element, pointerType: string) => element.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType }))
    over(t.row, "mouse")
    card(t, {}).parentElement!.focus()
    expect(t.near).toEqual([])
    const inside = card(t, { [LINK_PREVIEW_ATTRIBUTE]: "preview:7" })
    over(inside, "mouse")
    over(inside, "touch")
    inside.parentElement!.focus()
    expect(t.near).toEqual(["7:1", "7:1", "7:1"])
  })

  it("opens from the keyboard on the focused card", () => {
    const t = setup()
    const link = card(t, { [LINK_PREVIEW_ATTRIBUTE]: "preview:7" }).parentElement!
    link.focus()
    link.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }))
    expect(t.menu.entries.peek().map((entry) => entry.id)).toEqual(["openLink"])
    t.menu.close()
    expect(document.activeElement).toBe(link)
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
