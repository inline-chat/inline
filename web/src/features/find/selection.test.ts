// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { chatSelectionText } from "./selection"

const setup = () => {
  document.body.innerHTML = `<div id="one"><p>Yes, both.</p></div><div id="two"><span>Next</span><p>message</p></div>`
  const [one, two] = ["one", "two"].map((id) => document.getElementById(id)!)
  const text = (element: Element, selector: string) => element.querySelector(selector)!.firstChild!
  const select = (from: Node, start: number, to: Node, end: number) => {
    const range = document.createRange()
    range.setStart(from, start)
    range.setEnd(to, end)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
  }
  return { one: one!, two: two!, text, select }
}

describe("chatSelectionText", () => {
  it("reads a selection inside the message", () => {
    const { one, text, select } = setup()
    select(text(one, "p"), 0, text(one, "p"), 3)
    expect(chatSelectionText(document, one)).toBe("Yes")
  })

  it("reads the message a triple click took, which ends at the start of the next one", () => {
    const { one, two, text, select } = setup()
    select(text(one, "p"), 0, two.querySelector("span")!, 0)
    expect(chatSelectionText(document, one)?.trim()).toBe("Yes, both.")
  })

  it("reads nothing once some of the next message is selected too", () => {
    const { one, two, text, select } = setup()
    select(text(one, "p"), 0, text(two, "p"), 3)
    expect(chatSelectionText(document, one)).toBeUndefined()
  })
})
