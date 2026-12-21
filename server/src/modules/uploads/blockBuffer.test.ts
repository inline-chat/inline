import { describe, expect, test } from "bun:test"
import { UploadBlockBuffer } from "./blockBuffer"

const part = (length: number) => ({ bytes: new Uint8Array(length), sha256: new Uint8Array(32) })

describe("UploadBlockBuffer", () => {
  test("one session cannot hold more than its share across uploads", () => {
    const buffer = new UploadBlockBuffer(1_000, 60_000, () => 0, 400, 500)
    expect(buffer.hold(1, 0, part(300), 7)).toBe("held")
    expect(buffer.hold(2, 0, part(200), 7)).toBe("held")
    expect(buffer.hold(3, 0, part(1), 7)).toBe("full")
    // Another session still has room.
    expect(buffer.hold(4, 0, part(300), 8)).toBe("held")
    expect(buffer.sessionBytes(7)).toBe(500)
    expect(buffer.sessionBytes(8)).toBe(300)
  })

  test("a part that completes its block is held past the session's share", () => {
    const buffer = new UploadBlockBuffer(1_000, 60_000, () => 0, 400, 500)
    buffer.hold(1, 0, part(300), 7)
    buffer.hold(2, 0, part(200), 7)
    expect(buffer.hold(1, 1, part(50), 7)).toBe("full")
    expect(buffer.hold(1, 1, part(50), 7, true)).toBe("held")
    expect(buffer.sessionBytes(7)).toBe(550)
    // The per-upload cap still applies.
    expect(buffer.hold(1, 2, part(100), 7, true)).toBe("full")
  })

  test("released and dropped bytes return to the session's share", () => {
    const buffer = new UploadBlockBuffer(1_000, 60_000, () => 0, 400, 500)
    buffer.hold(1, 0, part(300), 7)
    buffer.hold(1, 1, part(100), 7)
    buffer.hold(2, 0, part(100), 7)
    buffer.release(1, 0, 2)
    expect(buffer.sessionBytes(7)).toBe(100)
    buffer.drop(2)
    expect(buffer.sessionBytes(7)).toBe(0)
    expect(buffer.bytes).toBe(0)
    expect(buffer.hold(3, 0, part(400), 7)).toBe("held")
  })

  test("a resent part is present, not counted twice", () => {
    const buffer = new UploadBlockBuffer(1_000, 60_000, () => 0, 400, 500)
    expect(buffer.hold(1, 0, part(300), 7)).toBe("held")
    expect(buffer.hold(1, 0, part(300), 7)).toBe("present")
    expect(buffer.sessionBytes(7)).toBe(300)
  })

  test("idle uploads are swept, freeing the session's share", () => {
    let now = 0
    const buffer = new UploadBlockBuffer(1_000, 100, () => now, 400, 500)
    buffer.hold(1, 0, part(300), 7)
    now = 150
    buffer.sweep()
    expect(buffer.sessionBytes(7)).toBe(0)
    expect(buffer.bytes).toBe(0)
  })

  test("uploads held without a session only count against the totals", () => {
    const buffer = new UploadBlockBuffer(1_000, 60_000, () => 0, 400, 500)
    expect(buffer.hold(1, 0, part(400))).toBe("held")
    expect(buffer.hold(2, 0, part(400))).toBe("held")
    expect(buffer.hold(3, 0, part(400))).toBe("full")
  })
})
