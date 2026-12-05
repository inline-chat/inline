import type { MessageRowId } from "@inline/core-protocol"
import { describe, expect, it } from "vitest"
import { MessageSelection } from "./message-selection"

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
