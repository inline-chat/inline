import { describe, expect, it } from "vitest"
import { isTransparentSample, PHOTO_SAMPLE_SIDE } from "./photo-shape"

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

describe("avatar photo transparency", () => {
  it("is false for a photo that fills its box", () => {
    expect(isTransparentSample(sample(() => true))).toBe(false)
  })

  it("is true for a character, a logo, a circle and a rounded icon", () => {
    expect(isTransparentSample(sample((x, y) => Math.abs(x - 0.5) <= y / 2))).toBe(true)
    expect(isTransparentSample(sample((x) => x < 0.3 || x > 0.7))).toBe(true)
    expect(isTransparentSample(sample((x, y) => Math.hypot(x - 0.5, y - 0.5) <= 0.5))).toBe(true)
    const beyondCorner = (v: number) => Math.max(0, Math.abs(v - 0.5) - 0.28)
    expect(isTransparentSample(sample((x, y) => Math.hypot(beyondCorner(x), beyondCorner(y)) <= 0.22))).toBe(true)
  })

  it("ignores a cell a hairline edge or stray pixels only dim", () => {
    const rgba = sample(() => true)
    for (let x = 0; x < PHOTO_SAMPLE_SIDE; x++) rgba[x * 4 + 3] = 220
    expect(isTransparentSample(rgba)).toBe(false)
  })
})
