import sharp from "sharp"
import { describe, expect, test } from "bun:test"
import { renderPhotoSizes } from "./photoSizes"

const photo = async (width: number, height: number, options: { alpha?: boolean; orientation?: number } = {}) => {
  const image = sharp({
    create: {
      width, height,
      channels: options.alpha ? 4 : 3,
      background: options.alpha ? { r: 10, g: 20, b: 30, alpha: 0.5 } : { r: 10, g: 20, b: 30 },
    },
  })
  if (options.alpha) return Uint8Array.from(await image.png().toBuffer())
  const withOrientation = options.orientation ? image.withMetadata({ orientation: options.orientation }) : image
  return Uint8Array.from(await withOrientation.jpeg().toBuffer())
}

describe("photo sizes", () => {
  test("a camera photo gets 1280, 800 and 320 boxes, largest first, as JPEG", async () => {
    const sizes = await renderPhotoSizes(await photo(1600, 1200))
    expect(sizes.map(({ type, width, height, mimeType }) => ({ type, width, height, mimeType }))).toEqual([
      { type: "e", width: 1280, height: 960, mimeType: "image/jpeg" },
      { type: "d", width: 800, height: 600, mimeType: "image/jpeg" },
      { type: "c", width: 320, height: 240, mimeType: "image/jpeg" },
    ])
    for (const size of sizes) {
      const metadata = await sharp(size.bytes).metadata()
      expect([metadata.format, metadata.width, metadata.height]).toEqual(["jpeg", size.width, size.height])
    }
  })

  test("never upscales and skips a box not smaller than the photo", async () => {
    expect((await renderPhotoSizes(await photo(1280, 720))).map((size) => size.type)).toEqual(["d", "c"])
    expect((await renderPhotoSizes(await photo(500, 900))).map((size) => [size.type, size.width, size.height]))
      .toEqual([["d", 444, 800], ["c", 178, 320]])
    expect((await renderPhotoSizes(await photo(800, 600))).map((size) => size.type)).toEqual(["c"])
    expect(await renderPhotoSizes(await photo(320, 200))).toEqual([])
  })

  test("applies the original's orientation", async () => {
    const sizes = await renderPhotoSizes(await photo(1600, 1200, { orientation: 6 }))
    expect(sizes.map((size) => [size.width, size.height])).toEqual([[960, 1280], [600, 800], [240, 320]])
    expect((await sharp(sizes[2]!.bytes).metadata()).orientation).toBeUndefined()
  })

  test("keeps transparency as PNG", async () => {
    const sizes = await renderPhotoSizes(await photo(1000, 1000, { alpha: true }))
    expect(sizes.map((size) => [size.type, size.mimeType])).toEqual([["d", "image/png"], ["c", "image/png"]])
    expect((await sharp(sizes[1]!.bytes).metadata()).hasAlpha).toBe(true)
  })

  test("takes other boxes, for other kinds of photos", async () => {
    const sizes = await renderPhotoSizes(await photo(1000, 1000), [{ type: "a", box: 160 }, { type: "b", box: 640 }])
    expect(sizes.map((size) => [size.type, size.width])).toEqual([["b", 640], ["a", 160]])
  })
})
