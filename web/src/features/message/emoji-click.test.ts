// @vitest-environment happy-dom
import { createManualClock, MenuController } from "@inline/ui"
import { afterEach, describe, expect, it } from "vitest"
import { messageEmojiAt } from "../emoji/quick"
import { emojiClicks } from "./emoji-click"

describe("the emoji at a place in a message's text", () => {
  it("is found whole from any part of it, and nothing beside it", () => {
    for (const emoji of ["🎉", "👍🏽", "❤️", "❤️‍🔥", "👩🏽‍💻", "👨‍👩‍👧‍👦", "🇮🇷", "1️⃣", "☝🏽", "🏳️‍🌈"]) {
      const start = "سلام a".length
      const text = `سلام a${emoji}b`
      for (let index = -1; index <= text.length; index++) {
        const inside = index >= start && index < start + emoji.length
        expect(messageEmojiAt(text, index)?.emoji, `${emoji} at ${index}`).toBe(inside ? emoji : undefined)
      }
    }
  })

  it("is none for text symbols and sequences that can't be a reaction", () => {
    for (const text of ["1", "#", "*", "a", " ", "©", "™", "✔", "✓", "▶", "❤\u{FE0E}", "🇺", "🏽", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"]) {
      expect(messageEmojiAt(text, 0), text).toBeUndefined()
    }
  })
})

/** Ten pixels to a UTF-16 unit, one line of 20 in a row. */
const UNIT = 10
const page = (html: string) => {
  const list = document.createElement("div")
  const row = document.createElement("div")
  row.setAttribute("data-message-row", "7:1")
  const text = document.createElement("p")
  text.setAttribute("data-kind", "messageText")
  row.append(text)
  list.append(row)
  document.body.replaceChildren(list)
  text.append(...new DOMParser().parseFromString(html, "text/html").body.childNodes)
  const nodes: { node: Text; start: number }[] = []
  let length = 0
  const walker = document.createTreeWalker(text, 4)
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    nodes.push({ node, start: length })
    length += node.data.length
  }
  document.caretPositionFromPoint = ((x: number) => {
    const at = Math.min(length, Math.round(x / UNIT))
    const place = [...nodes].reverse().find((each) => each.start < at) ?? nodes[0]!
    return { offsetNode: place.node, offset: at - place.start }
  }) as unknown as typeof document.caretPositionFromPoint
  Range.prototype.getClientRects = function (this: Range) {
    const from = nodes.find((each) => each.node === this.startContainer)!.start
    return [new DOMRect((from + this.startOffset) * UNIT, 0, (this.endOffset - this.startOffset) * UNIT, 20)] as unknown as DOMRectList
  }
  const clock = createManualClock()
  const reacted: string[] = []
  const stop = emojiClicks(
    (target) => (target as Element).closest?.("[data-message-row]")?.getAttribute("data-message-row") ?? null,
    (rowId, emoji) => reacted.push(`${rowId} ${emoji}`),
    clock,
  ).attach(list)
  const stamped = <E extends Event>(event: E, at: number): E => {
    Object.defineProperty(event, "timeStamp", { value: at })
    return event
  }
  const press = (x: number, extra: PointerEventInit = {}, y = 5) =>
    row.dispatchEvent(stamped(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0, clientX: x, clientY: y, ...extra }), 1000))
  const release = (x: number, extra: MouseEventInit = {}, held = 80, y = 5) =>
    row.dispatchEvent(stamped(new MouseEvent("click", { bubbles: true, detail: 1, clientX: x, clientY: y, ...extra }), 1000 + held))
  return { list, text, clock, reacted, stop, press, release }
}

describe("a click on an emoji in a message", () => {
  afterEach(() => document.getSelection()?.removeAllRanges())

  // "Done 🎉 now": the emoji is at 50 to 70.
  it("reacts with it, from either half, once it cannot become a double click", () => {
    const s = page("Done 🎉 now")
    for (const x of [52, 68]) {
      s.press(x)
      s.release(x)
      s.clock.advance(400)
      expect(s.reacted).toEqual([])
      s.clock.advance(20)
      expect(s.reacted.splice(0)).toEqual(["7:1 🎉"])
    }
    s.stop()
    s.press(60)
    s.release(60)
    s.clock.advance(1000)
    expect(s.reacted).toEqual([])
  })

  it("does nothing beside it, on a word, or on blank space the caret still answers for", () => {
    const s = page("Done 🎉")
    for (const [x, y] of [[20, 5], [44, 5], [90, 5], [60, 40]] as const) {
      s.press(x, {}, y)
      s.release(x, {}, 80, y)
      s.clock.advance(1000)
    }
    expect(s.reacted).toEqual([])
  })

  it("leaves a hold, a drag, a modifier, another button and a double click alone", () => {
    const s = page("Done 🎉🎉")
    const nothing = (act: () => void) => {
      act()
      s.clock.advance(1000)
      expect(s.reacted).toEqual([])
    }
    nothing(() => (s.press(60), s.release(60, {}, 400)))
    nothing(() => (s.press(60), s.release(80)))
    nothing(() => (s.press(60), s.release(60, { metaKey: true })))
    nothing(() => (s.press(60, { button: 2 }), s.release(60)))
    nothing(() => {
      s.press(60)
      s.release(60)
      s.clock.advance(150)
      s.press(60)
      s.release(60, { detail: 2 })
    })
    // Scrolling away; a resting finger is not that.
    nothing(() => {
      s.press(60)
      s.release(60)
      s.list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 3 }))
    })
    s.press(60)
    s.release(60)
    s.list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 0 }))
    s.clock.advance(1000)
    expect(s.reacted).toEqual(["7:1 🎉"])
  })

  it("leaves links, mentions and code alone", () => {
    for (const html of ['<a href="https://example.com/">🎉</a>', '<span data-kind="mention">🎉</span>', "<code>🎉</code>"]) {
      const s = page(html)
      s.press(10)
      s.release(10)
      s.clock.advance(1000)
      expect(s.reacted, html).toEqual([])
      s.stop()
    }
  })

  it("only ends a selection, and on a touch screen only closes the keyboard", () => {
    const s = page("Done 🎉")
    document.getSelection()!.selectAllChildren(s.text)
    s.press(60)
    document.getSelection()!.removeAllRanges()
    s.release(60)
    s.clock.advance(1000)
    const field = document.createElement("textarea")
    document.body.append(field)
    field.focus()
    s.press(60, { pointerType: "touch" })
    field.blur()
    s.release(60)
    s.clock.advance(1000)
    expect(s.reacted).toEqual([])
  })

  it("only closes a menu that is open, also one from before the list was there", () => {
    const menu = new MenuController({ label: "More", items: [{ type: "item", id: "copy", label: "Copy" }] })
    menu.open()
    const s = page("Done 🎉")
    const click = () => {
      s.press(60)
      s.release(60)
      s.clock.advance(1000)
      return s.reacted.splice(0)
    }
    expect(click()).toEqual([])
    expect(menu.isOpen.peek()).toBe(false)
    expect(click()).toEqual(["7:1 🎉"])
    menu.open()
    expect(click()).toEqual([])
    expect(click()).toEqual(["7:1 🎉"])
    menu.dispose()
  })
})
