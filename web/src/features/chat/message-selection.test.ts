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
})
