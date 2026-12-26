// @vitest-environment happy-dom
import type { MessageRowId } from "@inline/core-protocol"
import type { MessageID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { isDeleted, MessageSelection } from "./message-selection"

const id = (value: string) => value as MessageRowId

describe("MessageSelection", () => {
  const make = (selectable: Set<string> = new Set(["a", "b", "c"])) => new MessageSelection({ selectable: (rowId) => selectable.has(rowId) })

  it("starts with the row Select was chosen on, and toggles rows while on", () => {
    const selection = make()
    selection.toggle(id("a"))
    expect(selection.active.peek()).toBe(false)
    selection.begin(id("a"))
    selection.toggle(id("b"))
    expect([...selection.selected.peek()]).toEqual(["a", "b"])
    expect(selection.count.peek()).toBe(2)
    selection.toggle(id("a"))
    expect([...selection.selected.peek()]).toEqual(["b"])
  })

  it("toggles an album's photos with its bubble, so Delete never takes a photo shown deselected", () => {
    const album: Record<string, MessageRowId[]> = { bubble: [id("p1"), id("p2"), id("bubble")] }
    const selection = new MessageSelection({ selectable: () => true, group: (rowId) => album[rowId] })
    // Select on the album begins every photo (`MessageActions` expands it).
    for (const member of album["bubble"]!) selection.begin(member)
    selection.begin(id("other"))
    selection.toggle(id("bubble"))
    expect([...selection.selected.peek()]).toEqual(["other"])
    selection.toggle(id("bubble"))
    expect([...selection.selected.peek()].sort()).toEqual(["bubble", "other", "p1", "p2"])
  })

  it("has the Mac's keys while it is on: all, copy, forward and delete, but not a button's Return or a field's keys", () => {
    const pressed: string[] = []
    const say = (what: string) => () => void pressed.push(what)
    const selection = new MessageSelection({
      selectable: (rowId) => rowId !== "service",
      order: () => [id("a"), id("service"), id("b"), id("c")],
      onKey: { copy: say("copy"), forward: say("forward"), delete: say("delete") },
    })
    document.body.innerHTML = `<div><div id="root" tabindex="-1"></div><button></button><input></div>`
    const detach = selection.attach(document.getElementById("root")!)
    const key = (name: string, init: KeyboardEventInit = {}, target: Element = document.getElementById("root")!) => {
      ;(target as HTMLElement).focus()
      const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })
      target.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(key("a", { metaKey: true })).toBe(false)
    selection.begin(id("b"))
    expect(key("a", { metaKey: true })).toBe(true)
    expect([...selection.selected.peek()]).toEqual(["b", "a", "c"])
    expect([key("c", { metaKey: true }), key("Enter"), key("Backspace")]).toEqual([true, true, true])
    expect(pressed).toEqual(["copy", "forward", "delete"])
    expect([key("Enter", {}, document.querySelector("button")!), key("Backspace", {}, document.querySelector("input")!), key("c")]).toEqual([false, false, false])
    expect(key("Escape")).toBe(true)
    expect(key("c", { metaKey: true })).toBe(false)
    expect(pressed).toHaveLength(3)
    detach()
  })

  it("ends when its last message is deleted, and goes on with the others before", () => {
    const selection = make()
    selection.begin(id("a"))
    selection.begin(id("b"))
    selection.drop([id("a"), id("c")])
    expect([...selection.selected.peek()]).toEqual(["b"])
    expect(selection.active.peek()).toBe(true)
    selection.drop([id("b")])
    expect(selection.active.peek()).toBe(false)
  })

  it("takes a message for deleted only where the loaded history goes past it", () => {
    const at = (hasOlder: boolean, hasNewer: boolean) => ({ messageIds: ["9", "11"] as MessageID[], hasOlder, hasNewer })
    const deleted = (messageId: string, range: ReturnType<typeof at>) => isDeleted(messageId as MessageID, range)
    expect(deleted("10", at(true, true))).toBe(true)
    expect(deleted("9", at(true, true))).toBe(false)
    expect(deleted("8", at(true, false))).toBe(false)
    expect(deleted("8", at(false, true))).toBe(true)
    expect(deleted("12", at(false, true))).toBe(false)
    expect(deleted("12", at(true, false))).toBe(true)
  })

  describe("a Shift-click", () => {
    const rows = ["a", "b", "service", "c", "p1", "p2", "bubble", "d", "e"].map(id)
    const album = [id("p1"), id("p2"), id("bubble")]
    const ranged = (order = rows) =>
      new MessageSelection({
        selectable: (rowId) => rowId !== "service",
        group: (rowId) => (rowId === "bubble" ? album : undefined),
        order: () => order,
      })
    const picked = (selection: MessageSelection) => [...selection.selected.peek()].sort()

    it("selects from the last picked row to this one, down or up, and back again", () => {
      const selection = ranged()
      selection.begin(id("b"))
      selection.selectTo(id("bubble"))
      expect(picked(selection)).toEqual(["b", "bubble", "c", "p1", "p2"])
      selection.selectTo(id("e"))
      expect(picked(selection)).toEqual(["b", "bubble", "c", "d", "e", "p1", "p2"])
      selection.selectTo(id("c"))
      expect(picked(selection)).toEqual(["b", "c"])
      const up = ranged()
      up.begin(id("d"))
      up.selectTo(id("bubble"))
      expect(picked(up)).toEqual(["bubble", "d", "p1", "p2"])
      up.selectTo(id("a"))
      expect(picked(up)).toEqual(["a", "b", "bubble", "c", "d", "p1", "p2"])
    })

    it("starts from the last row still picked when one was removed", () => {
      const selection = ranged()
      selection.begin(id("a"))
      selection.toggle(id("d"))
      selection.toggle(id("d"))
      selection.selectTo(id("c"))
      expect(picked(selection)).toEqual(["a", "b", "c"])
    })

    it("picks only this row when the last picked one is no longer loaded", () => {
      const selection = ranged([id("c"), id("d"), id("e")])
      selection.begin(id("a"))
      selection.selectTo(id("e"))
      expect(picked(selection)).toEqual(["a", "e"])
    })

    it("does nothing on a row that cannot be selected, or with no selection on", () => {
      const selection = ranged()
      selection.selectTo(id("c"))
      expect(selection.active.peek()).toBe(false)
      selection.begin(id("a"))
      selection.selectTo(id("service"))
      expect(picked(selection)).toEqual(["a"])
    })
  })

  it("never takes a row that cannot be selected (a service row, a send in flight)", () => {
    const selection = make(new Set(["a"]))
    selection.begin(id("x"))
    expect(selection.active.peek()).toBe(false)
    selection.begin(id("a"))
    selection.toggle(id("x"))
    expect([...selection.selected.peek()]).toEqual(["a"])
  })

  it("ends when the last row is removed and on clear", () => {
    const selection = make()
    selection.begin(id("a"))
    selection.toggle(id("a"))
    expect(selection.active.peek()).toBe(false)

    selection.begin(id("b"))
    selection.clear()
    expect(selection.active.peek()).toBe(false)
    expect(selection.count.peek()).toBe(0)
  })

  it("records when its pane was last touched, so Select reaches the pane whose menu was used", () => {
    // A minimal root (Node's EventTarget does not match a boolean capture flag on removal).
    const pane = () => {
      const listeners = new Map<string, Set<() => void>>()
      return {
        ownerDocument: { addEventListener() {}, removeEventListener() {} },
        dataset: {},
        querySelectorAll: () => [],
        parentElement: null,
        addEventListener: (type: string, fn: () => void) => void (listeners.get(type) ?? listeners.set(type, new Set()).get(type)!).add(fn),
        removeEventListener: (type: string, fn: () => void) => void listeners.get(type)?.delete(fn),
        dispatchEvent: (event: Event) => {
          for (const fn of listeners.get(event.type) ?? []) fn()
        },
      }
    }
    const left = make()
    const right = make()
    const leftRoot = pane()
    const rightRoot = pane()
    const detachLeft = left.attach(leftRoot as never)
    const detachRight = right.attach(rightRoot as never)
    expect(left.touchedAt).toBe(0)
    rightRoot.dispatchEvent(new Event("contextmenu"))
    leftRoot.dispatchEvent(new Event("pointerdown"))
    expect(left.touchedAt).toBeGreaterThan(right.touchedAt)
    rightRoot.dispatchEvent(new Event("focusin"))
    expect(right.touchedAt).toBeGreaterThan(left.touchedAt)
    detachLeft()
    detachRight()
    const before = left.touchedAt
    leftRoot.dispatchEvent(new Event("pointerdown"))
    expect(left.touchedAt).toBe(before)
  })
})
