import type { MessageID } from "@inline/ids"
import { describe, expect, it } from "vitest"
import { advancePinnedBar, emptyPinnedBar, pinnedBarTitle, updatePinnedBar, type PinnedBarState } from "./pinned-bar"

const ids = (...values: number[]) => values.map((value) => String(value) as MessageID)
const bar = (...values: number[]) => updatePinnedBar(emptyPinnedBar, ids(...values))
const advance = (state: PinnedBarState) => advancePinnedBar(state).state

// The Mac's `PinnedMessageBarTests`.
describe("pinned bar (Mac PinnedMessageBar)", () => {
  it("starts on the newest pin in chat order", () => {
    const state = bar(30, 10, 20)
    expect(state.messageIds).toEqual(ids(10, 20, 30))
    expect(state.shown).toBe("30")
    expect(pinnedBarTitle(state)).toBe("Pinned Message")
  })

  it("walks to older pins on each click and wraps to the newest", () => {
    let state = bar(10, 20, 30)
    let step = advancePinnedBar(state)
    expect(step.target).toBe("30")
    state = step.state
    expect(state.shown).toBe("20")
    expect(pinnedBarTitle(state)).toBe("Pinned Message #2")
    step = advancePinnedBar(state)
    expect(step.target).toBe("20")
    expect(pinnedBarTitle(step.state)).toBe("Pinned Message #1")
    expect(advancePinnedBar(step.state).state.shown).toBe("30")
  })

  it("titles two pins as Telegram does", () => {
    expect(pinnedBarTitle(advance(bar(5)))).toBe("Pinned Message")
    expect(pinnedBarTitle(advance(bar(5, 9)))).toBe("Previous Message")
  })

  it("shows a new pin at once, falls back on unpin, and keeps the pin on unrelated changes", () => {
    expect(updatePinnedBar(bar(10, 30), ids(10, 20, 30)).shown).toBe("20")
    let state = advance(bar(10, 20, 30))
    state = updatePinnedBar(state, ids(10, 30))
    expect(state.shown).toBe("10")
    state = updatePinnedBar(state, ids(30))
    expect(state.shown).toBe("30")
    expect(updatePinnedBar(state, []).shown).toBeUndefined()
    expect(updatePinnedBar(advance(bar(10, 20, 30)), ids(20, 30)).shown).toBe("20")
  })
})
