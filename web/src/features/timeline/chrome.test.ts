import type { TimelineWindow } from "@inline/timeline"
import { describe, expect, it } from "vitest"
import { isEmpty, isFailed, isLoadingFirst, newerEdge, olderEdge, type EdgeInput } from "./chrome"

const LIVE: TimelineWindow = { hasOlder: true, hasNewer: false, atLatest: true, loading: "none" }

const input = (overrides: Partial<EdgeInput> = {}): EdgeInput => ({
  window: LIVE,
  range: { start: 0, end: 50 },
  length: 50,
  hidden: false,
  ...overrides,
})

describe("olderEdge", () => {
  it("loading wins while the core loads an older page", () => {
    expect(olderEdge(input({ window: { ...LIVE, loading: "older" } }))).toBe("loading")
  })

  it("more while older rows exist, loaded or not", () => {
    expect(olderEdge(input())).toBe("more")
    expect(olderEdge(input({ window: { ...LIVE, hasOlder: false }, range: { start: 10, end: 50 } }))).toBe("more")
  })

  it("start at the beginning of the conversation, and without a window", () => {
    expect(olderEdge(input({ window: { ...LIVE, hasOlder: false } }))).toBe("start")
    expect(olderEdge(input({ window: undefined }))).toBe("start")
  })
})

describe("an edge whose page never came", () => {
  it("offers to ask again at that end only, once nothing is on its way and every loaded row is drawn", () => {
    const older: TimelineWindow = { ...LIVE, failedEdge: "older" }
    expect(olderEdge(input({ window: older }))).toBe("failed")
    expect(olderEdge(input({ window: { ...older, loading: "older" } }))).toBe("loading")
    expect(olderEdge(input({ window: older, range: { start: 10, end: 50 } }))).toBe("more")
    expect(newerEdge(input({ window: older }))).toBe("none")

    const newer: TimelineWindow = { ...LIVE, atLatest: false, hasNewer: true, failedEdge: "newer" }
    expect(newerEdge(input({ window: newer }))).toBe("failed")
    expect(newerEdge(input({ window: { ...newer, loading: "newer" } }))).toBe("loading")
    expect(newerEdge(input({ window: newer, range: { start: 0, end: 40 } }))).toBe("more")
    expect(olderEdge(input({ window: newer }))).toBe("more")
  })
})

describe("newerEdge", () => {
  it("none when the rendered rows reach the live end", () => {
    expect(newerEdge(input())).toBe("none")
    expect(newerEdge(input({ window: undefined }))).toBe("none")
  })

  it("more when rows below are loaded but not rendered, or the window stops short of latest", () => {
    expect(newerEdge(input({ range: { start: 0, end: 40 } }))).toBe("more")
    expect(newerEdge(input({ window: { ...LIVE, atLatest: false, hasNewer: true } }))).toBe("more")
  })

  it("loading while the core loads a newer page", () => {
    expect(newerEdge(input({ window: { ...LIVE, atLatest: false, hasNewer: true, loading: "newer" } }))).toBe("loading")
  })
})

describe("isEmpty", () => {
  it("only for a chat with no messages that is neither loading nor hidden", () => {
    expect(isEmpty(input({ length: 0, range: { start: 0, end: 0 }, window: { ...LIVE, hasOlder: false } }))).toBe(true)
    expect(isEmpty(input({ length: 0, range: { start: 0, end: 0 }, window: { ...LIVE, loading: "initial" } }))).toBe(false)
    expect(isEmpty(input({ length: 0, range: { start: 0, end: 0 }, hidden: true }))).toBe(false)
    expect(isEmpty(input())).toBe(false)
  })

  it("never for a chat whose first page was refused, or that has history elsewhere", () => {
    const none = { length: 0, range: { start: 0, end: 0 } }
    const start: TimelineWindow = { ...LIVE, hasOlder: false }
    expect(isEmpty(input({ ...none, window: start }))).toBe(true)
    expect(isEmpty(input({ ...none, window: { ...start, failed: true } }))).toBe(false)
    expect(isEmpty(input({ ...none, window: { ...start, hasOlder: true } }))).toBe(false)
    expect(isFailed(input({ ...none, window: { ...start, failed: true } }))).toBe(true)
    expect(isFailed(input({ window: { ...start, failed: true } }))).toBe(false)
  })

  it("is loading while the first page is on its way with nothing to show, rows or not hidden", () => {
    const none = { length: 0, range: { start: 0, end: 0 } }
    expect(isLoadingFirst(input({ ...none, window: { ...LIVE, loading: "initial" } }))).toBe(true)
    expect(isLoadingFirst(input({ window: { ...LIVE, loading: "initial" } }))).toBe(false)
    expect(isLoadingFirst(input({ ...none }))).toBe(false)
  })
})
