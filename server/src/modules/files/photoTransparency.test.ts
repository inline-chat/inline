import { describe, expect, test } from "bun:test"
import sharp from "sharp"
import { isPhotoTransparent } from "./photoTransparency"

const svg = (shape: string, width = 400, height = 400) =>
  sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${shape}</svg>`))

describe("photo transparency", () => {
  test("is true for a shape on a clear background, a circle and a rounded icon, in any format", async () => {
    const circle = svg('<circle cx="200" cy="200" r="200" fill="#c85014"/>')
    expect(await isPhotoTransparent(await svg('<path d="M200 20 L380 380 H20 Z" fill="#f2c21a"/>').png().toBuffer())).toBe(true)
    expect(await isPhotoTransparent(await circle.clone().png().toBuffer())).toBe(true)
    expect(await isPhotoTransparent(await circle.clone().webp().toBuffer())).toBe(true)
    expect(await isPhotoTransparent(await svg('<rect width="400" height="400" rx="90" fill="#3a7bd5"/>').png().toBuffer())).toBe(true)
  })

  test("is false for opaque photos, with or without an alpha channel", async () => {
    const full = svg('<rect width="400" height="400" fill="#3a7bd5"/>')
    const png = await full.clone().png().toBuffer()
    expect((await sharp(png).metadata()).hasAlpha).toBe(true)
    expect(await isPhotoTransparent(png)).toBe(false)
    expect(await isPhotoTransparent(await full.clone().flatten().jpeg().toBuffer())).toBe(false)
  })

  test("ignores stray pixels and hairline edges, at any proportion", async () => {
    const inset = svg('<rect x="1" y="1" width="1198" height="398" fill="#3a7bd5"/>', 1200, 400)
    expect(await isPhotoTransparent(await inset.png().toBuffer())).toBe(false)
  })
})
