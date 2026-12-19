import { describe, expect, it } from "vitest"
import { hasHoleInCircle, PHOTO_SAMPLE_SIDE } from "./photo-shape"

/** A sample that is opaque where `isOpaque` says so; x and y run 0 to 1 from the top left. */
const sample = (isOpaque: (x: number, y: number) => boolean) => {
  const rgba = new Uint8ClampedArray(PHOTO_SAMPLE_SIDE ** 2 * 4)
  for (let y = 0; y < PHOTO_SAMPLE_SIDE; y++) {
    for (let x = 0; x < PHOTO_SAMPLE_SIDE; x++) {
      rgba[(y * PHOTO_SAMPLE_SIDE + x) * 4 + 3] = isOpaque((x + 0.5) / PHOTO_SAMPLE_SIDE, (y + 0.5) / PHOTO_SAMPLE_SIDE) ? 255 : 0
    }
  }
  return rgba
}

describe("avatar photo shape", () => {
  it("keeps the circle for photos that fill it", () => {
    expect(hasHoleInCircle(sample(() => true))).toBe(false)
    expect(hasHoleInCircle(sample((x, y) => Math.hypot(x - 0.5, y - 0.5) <= 0.5))).toBe(false)
  })

  it("shows a character or a logo whole", () => {
    // A triangle, point up, and a logo in two separate parts.
    expect(hasHoleInCircle(sample((x, y) => Math.abs(x - 0.5) <= y / 2))).toBe(true)
    expect(hasHoleInCircle(sample((x) => x < 0.3 || x > 0.7))).toBe(true)
  })

  it("ignores a stray see-through pixel", () => {
    const rgba = sample(() => true)
    rgba[(16 * PHOTO_SAMPLE_SIDE + 16) * 4 + 3] = 0
    expect(hasHoleInCircle(rgba)).toBe(false)
  })
})
