import { describe, expect, it } from "vitest"
import { HEADER_GAP, HEADER_HEIGHT, headerTop, pinLift } from "./sticky"

describe("the sticky avatar", () => {
  it("rests in its row while its place is in sight", () => {
    expect(pinLift({ restBottom: 500, height: 36, edge: 600, spanTop: 100 })).toBe(0)
  })

  it("is lifted to keep its bottom on the edge while its place is below it", () => {
    expect(pinLift({ restBottom: 800, height: 36, edge: 600, spanTop: 100 })).toBe(200)
  })

  it("never rises above the top of its group", () => {
    // The group's top is 420; the pin is 36 tall, so it can rise until its top is there.
    expect(pinLift({ restBottom: 800, height: 36, edge: 400, spanTop: 420 })).toBe(800 - 36 - 420)
  })

  it("is not lifted when its group starts below the pin's top (a one-row group)", () => {
    expect(pinLift({ restBottom: 800, height: 36, edge: 600, spanTop: 780 })).toBe(0)
  })

  it("rises freely when its group started above the rendered rows", () => {
    expect(pinLift({ restBottom: 5000, height: 36, edge: 600, spanTop: Number.NEGATIVE_INFINITY })).toBe(4400)
  })
})

describe("the floating day header", () => {
  const usableTop = 50

  it("floats at its place when its day's row is above the rows on screen", () => {
    expect(headerTop({ usableTop })).toBe(usableTop + HEADER_GAP)
    expect(headerTop({ usableTop, ownTop: usableTop - 300 })).toBe(usableTop + HEADER_GAP)
  })

  it("hides while its day's own row is in sight, and takes the pill over when the row reaches its place", () => {
    expect(headerTop({ usableTop, ownTop: usableTop + 1 })).toBeNull()
    expect(headerTop({ usableTop, ownTop: usableTop })).toBe(usableTop + HEADER_GAP)
  })

  it("is pushed up by the next day's row as it arrives", () => {
    // The next row's pill is still below the header: no push.
    expect(headerTop({ usableTop, nextTop: usableTop + 200 })).toBe(usableTop + HEADER_GAP)
    // The next row's pill meets the header's bottom: the header moves up with it.
    const nextTop = usableTop + 10
    expect(headerTop({ usableTop, nextTop })).toBe(nextTop + HEADER_GAP - HEADER_HEIGHT)
  })
})
