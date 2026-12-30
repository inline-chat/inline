// @vitest-environment happy-dom
import { effect } from "@inline/reactive"
import { afterEach, describe, expect, test, vi } from "vitest"
import { openLayerCount } from "../foundations/dismiss"
import { click, h, keydown, mount, pointer, press, setRect } from "../testing/dom"
import { ContextMenuController } from "./controller"

const selected: string[] = []

const setup = (shouldOpen?: (event: MouseEvent) => boolean) => {
  const menu = new ContextMenuController({
    label: "Message actions",
    items: [
      { type: "item", id: "reply", label: "Reply", onSelect: () => selected.push("reply") },
      { type: "item", id: "copy", label: "Copy", onSelect: () => selected.push("copy") },
    ],
    shouldOpen,
  })
  const target = mount(h("div", { tabindex: 0 }, "A message"))
  const content = h("div")
  target.append(content)
  menu.target.attach(target)
  menu.content.attach(content)
  for (const id of ["reply", "copy"]) {
    const element = h("div", {}, id)
    content.append(element)
    menu.item(id).attach(element)
  }
  return { menu, target, content }
}

const contextmenu = (target: Element, x: number, y: number) => {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 })
  target.dispatchEvent(event)
  return event
}

afterEach(() => {
  selected.length = 0
  document.body.replaceChildren()
})

describe("context menu", () => {
  test("a secondary click opens at the pointer with nothing highlighted and suppresses the browser menu", () => {
    const { menu, target, content } = setup()
    pointer(target, "pointerdown", { button: 2, clientX: 40, clientY: 50 })
    const event = contextmenu(target, 40, 50)
    expect(event.defaultPrevented).toBe(true)
    expect(menu.menu.isOpen.peek()).toBe(true)
    expect(menu.menu.highlightedId.peek()).toBeNull()
    expect(content.getAttribute("aria-label")).toBe("Message actions")
    expect(content.style.left).toBe("40px")
    expect(content.style.top).toBe("52px")
    menu.dispose()
  })

  test("the context menu key opens at the target with the first item focused, and Escape returns focus", () => {
    const { menu, target } = setup()
    target.focus()
    press("ContextMenu")
    contextmenu(target, 0, 0)
    expect(document.activeElement?.textContent).toBe("reply")
    press("ArrowDown")
    press("Enter")
    expect(selected).toEqual(["copy"])
    expect(document.activeElement).toBe(target)
    expect(openLayerCount(document)).toBe(0)
    menu.dispose()
  })

  test("a second secondary click elsewhere reopens at the new point", () => {
    const { menu, target, content } = setup()
    pointer(target, "pointerdown", { button: 2 })
    contextmenu(target, 10, 10)
    pointer(target, "pointerdown", { button: 2 })
    contextmenu(target, 100, 120)
    expect(menu.menu.isOpen.peek()).toBe(true)
    expect(content.style.left).toBe("100px")
    expect(openLayerCount(document)).toBe(1)
    menu.dispose()
  })

  test("the word Safari selects under a secondary click is not a selection the menu can use; one made before is", () => {
    const { menu, target } = setup()
    const selection = document.getSelection()!
    const text = target.firstChild!
    const selectedAtOpen: string[] = []
    const stop = effect(() => {
      if (menu.menu.isOpen.get()) selectedAtOpen.push(selection.toString())
    })
    // Safari: the press, then the word, then the request.
    selection.removeAllRanges()
    pointer(target, "pointerdown", { button: 2 })
    selection.setBaseAndExtent(text, 2, text, 9)
    contextmenu(target, 10, 10)
    menu.menu.close()
    // Selected by hand, then asked for the menu on it.
    selection.setBaseAndExtent(text, 0, text, 9)
    pointer(target, "pointerdown", { button: 2 })
    contextmenu(target, 10, 10)
    menu.menu.close()
    // The same word further on is still Safari's.
    const other = target.appendChild(document.createTextNode("A message"))
    pointer(target, "pointerdown", { button: 2 })
    selection.setBaseAndExtent(other, 0, other, 9)
    contextmenu(target, 10, 10)
    expect(selectedAtOpen).toEqual(["", "A message", ""])
    stop()
    menu.dispose()
  })

  test("shouldOpen can leave the browser menu in place", () => {
    const { menu, target } = setup(() => false)
    const event = contextmenu(target, 10, 10)
    expect(event.defaultPrevented).toBe(false)
    expect(menu.menu.isOpen.peek()).toBe(false)
  })

  test("Shift+F10 opens from keydown, and the platform's contextmenu for the same key is not a second request", () => {
    const { menu, target } = setup()
    target.focus()
    const down = keydown(target, "F10", { shiftKey: true })
    expect(down.defaultPrevented).toBe(true)
    const event = contextmenu(target, 0, 0)
    expect(event.defaultPrevented).toBe(true)
    expect(openLayerCount(document)).toBe(1)
    expect(document.activeElement?.textContent).toBe("reply")
    menu.dispose()
  })

  test("openAt opens at a rectangle, as from the keyboard when asked, and focus returns", () => {
    const { menu, target } = setup()
    target.focus()
    menu.openAt({ x: 5, y: 6, width: 20, height: 10 }, { keyboard: true })
    expect(menu.menu.highlightedId.peek()).toBe("reply")
    press("Escape")
    expect(document.activeElement).toBe(target)
    menu.dispose()
  })

  describe("opened from a button", () => {
    /** Two buttons on one menu, wired as the app's are; a mouse press on either leaves focus alone. */
    const withButtons = () => {
      const t = setup()
      const button = (x: number) => {
        const element = mount(h("button"))
        setRect(element, x, 10, 24, 24)
        element.addEventListener("click", (event) => t.menu.toggleFrom(element, { keyboard: event.detail === 0 }))
        return element
      }
      const mouse = (target: Element) => {
        pointer(target, "pointerdown")
        pointer(target, "pointerup")
        click(target)
      }
      return { ...t, isOpen: t.menu.menu.isOpen, first: button(10), second: button(200), mouse }
    }

    test("a click on the button closes the menu it opened, focus goes back, and the next click opens it again", () => {
      const { menu, isOpen, target, first, mouse } = withButtons()
      target.focus()
      mouse(first)
      expect(isOpen.peek()).toBe(true)
      expect(document.activeElement).not.toBe(target)
      mouse(first)
      expect(isOpen.peek()).toBe(false)
      expect(document.activeElement).toBe(target)
      expect(openLayerCount(document)).toBe(0)
      mouse(first)
      expect(isOpen.peek()).toBe(true)
      menu.dispose()
    })

    test("a press on the button that never becomes a click leaves the menu open; a press elsewhere closes it", () => {
      const { menu, isOpen, target, first, mouse } = withButtons()
      mouse(first)
      pointer(first, "pointerdown")
      expect(isOpen.peek()).toBe(true)
      pointer(target, "pointerdown")
      expect(isOpen.peek()).toBe(false)
      menu.dispose()
    })

    test("another button moves the menu to itself, and a second click there closes it", () => {
      const { menu, isOpen, content, first, second, mouse } = withButtons()
      mouse(first)
      mouse(second)
      expect(isOpen.peek()).toBe(true)
      expect(content.style.left).toBe("200px")
      mouse(second)
      expect(isOpen.peek()).toBe(false)
      menu.dispose()
    })

    test("a menu opened by a secondary click is not the button's: a click on the button opens it there", () => {
      const { menu, isOpen, content, target, first, mouse } = withButtons()
      mouse(first)
      pointer(target, "pointerdown", { button: 2 })
      contextmenu(target, 40, 50)
      mouse(first)
      expect(isOpen.peek()).toBe(true)
      expect(content.style.left).toBe("10px")
      menu.dispose()
    })
  })
})

describe("a finger's menu", () => {
  const open = (options: { touchAnchor?: (target: Element) => DOMRect }) => {
    const menu = new ContextMenuController({ label: "Message actions", items: [{ type: "item", id: "reply", label: "Reply" }], ...options })
    const target = mount(h("div", {}, "A message"))
    const content = mount(h("div"))
    menu.target.attach(target)
    menu.content.attach(content)
    return { menu, target, content }
  }

  test("stands beside what it is about, and a mouse's at the pointer", () => {
    const { menu, target, content } = open({ touchAnchor: () => new DOMRect(30, 100, 200, 60) })
    pointer(target, "pointerdown", { pointerType: "touch" })
    contextmenu(target, 90, 120)
    expect([content.style.left, content.style.top]).toEqual(["30px", "162px"])
    menu.menu.close()
    pointer(target, "pointerdown", { pointerType: "mouse", button: 2 })
    contextmenu(target, 90, 120)
    expect([content.style.left, content.style.top]).toEqual(["90px", "122px"])
    menu.dispose()
  })

  test("waits for the keyboard to go when that leaves it no room", async () => {
    const visual = Object.assign(new EventTarget(), { width: 390, height: 380, offsetLeft: 0, offsetTop: 0, scale: 1 })
    vi.stubGlobal("visualViewport", visual)
    const field = mount(h("input"))
    const { menu, target } = open({})
    field.focus()
    pointer(target, "pointerdown", { pointerType: "touch" })
    contextmenu(target, 90, 120)
    expect(menu.menu.isOpen.peek()).toBe(false)
    expect(document.activeElement).not.toBe(field)
    visual.height = 716
    visual.dispatchEvent(new Event("resize"))
    await vi.waitFor(() => expect(menu.menu.isOpen.peek()).toBe(true))
    menu.dispose()
    vi.unstubAllGlobals()
  })

  test("does not open once what it was for is gone, while it waits for the keyboard", async () => {
    vi.stubGlobal("visualViewport", Object.assign(new EventTarget(), { width: 390, height: 380, offsetLeft: 0, offsetTop: 0, scale: 1 }))
    vi.useFakeTimers()
    mount(h("input")).focus()
    const { menu, target } = open({})
    pointer(target, "pointerdown", { pointerType: "touch" })
    contextmenu(target, 90, 120)
    menu.dispose()
    vi.advanceTimersByTime(2_000)
    expect([menu.menu.isOpen.peek(), openLayerCount(document)]).toEqual([false, 0])
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
})
