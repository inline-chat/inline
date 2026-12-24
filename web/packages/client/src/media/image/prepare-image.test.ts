import { describe, expect, it } from "vitest"
import { PART_SIZE } from "../constants"
import { ascii, chunk, exif, jpeg, png, type Bytes } from "../testing/pictures"
import { createImagePreparer, sendsAsFile, type ImageCodec } from "./prepare-image"

const camera = jpeg(exif({ make: "Apple" }))
const picture = (type: string, bytes: Bytes = type === "image/jpeg" ? jpeg() : type === "image/png" ? png() : [1, 2, 3]) => new Blob([Uint8Array.from(bytes)], { type })

/** A codec for a picture of this size. A copy's bytes follow its pixels and quality. */
const codecFor = (
  image: { width: number; height: number } | undefined,
  /** `transparent: "barely"`: some pixels are, too few or too little to show in a sample of the picture. */
  options: { transparent?: boolean | "barely"; bytesPerPixel?: number; encodesAs?: string } = {},
) => {
  const encodes: { width: number; height: number; type: string; quality: number | undefined }[] = []
  let open = 0
  const codec: ImageCodec = {
    async decode() {
      if (!image) throw new Error("not a picture")
      open += 1
      return { ...image, close: () => void (open -= 1) }
    },
    draw: (_image, width, height) => ({
      isTransparent: (below = 255) => options.transparent === true || (options.transparent === "barely" && below === 255 && width > 32),
      async encode(type, quality) {
        encodes.push({ width, height, type, quality })
        return new Blob([new Uint8Array(Math.ceil(width * height * (options.bytesPerPixel ?? 0.01) * (quality ?? 1)))], { type: options.encodesAs ?? type })
      },
    }),
  }
  const prepare = (file: Blob) => createImagePreparer(codec).prepareImage(file)
  return { prepare, photos: () => encodes.filter(({ width, height }) => Math.max(width, height) > 40), encodes, open: () => open }
}

describe("a photo", () => {
  it("goes at 1600 px when a camera took it, and at 2560 px when it is anything else", async () => {
    const fake = codecFor({ width: 4000, height: 3000 })
    expect(await fake.prepare(picture("image/jpeg", camera))).toMatchObject({ kind: "photo", mimeType: "image/jpeg", width: 1600, height: 1200 })
    expect(await fake.prepare(picture("image/jpeg"))).toMatchObject({ kind: "photo", mimeType: "image/jpeg", width: 2560, height: 1920 })
    expect(fake.photos()).toEqual([
      { width: 1600, height: 1200, type: "image/jpeg", quality: 0.8 },
      { width: 2560, height: 1920, type: "image/jpeg", quality: 0.8 },
    ])
    expect(fake.open()).toBe(0)
  })

  it("is never enlarged", async () => {
    expect(await codecFor({ width: 800, height: 600 }).prepare(picture("image/webp"))).toMatchObject({ width: 800, height: 600 })
  })

  it("is a JPEG, and a PNG only when some of it is see-through", async () => {
    const size = { width: 3000, height: 1000 }
    for (const type of ["image/png", "image/webp", "image/avif", "image/heic"]) {
      expect(await codecFor(size).prepare(picture(type))).toMatchObject({ kind: "photo", mimeType: "image/jpeg", width: 2560 })
      const seeThrough = codecFor(size, { transparent: true })
      expect(await seeThrough.prepare(picture(type))).toMatchObject({ kind: "photo", mimeType: "image/png", width: 2560 })
      expect(seeThrough.photos()).toEqual([{ width: 2560, height: 853, type: "image/png", quality: undefined }])
    }
  })

  it("says whether it is see-through, by the server's rule: a few stray or soft pixels do not count", async () => {
    const says = async (type: string, transparent: boolean | "barely") => {
      const photo = await codecFor({ width: 800, height: 600 }, { transparent }).prepare(picture(type))
      return photo.kind === "photo" && [photo.mimeType, photo.transparent]
    }
    expect(await says("image/png", true)).toEqual(["image/png", true])
    expect(await says("image/png", "barely")).toEqual(["image/png", false])
    expect(await says("image/webp", false)).toEqual(["image/jpeg", false])
    // A small opaque screenshot goes as it is, a PNG.
    expect(await says("image/png", false)).toEqual(["image/png", false])
  })

  it("from a camera gives up a little quality to go in one part, and none when that does not help", async () => {
    const size = { width: 1600, height: 1200 }
    const qualities = async (bytesAtFullQuality: number, file = picture("image/jpeg", camera)) => {
      const fake = codecFor(size, { bytesPerPixel: bytesAtFullQuality / (1600 * 1200) })
      const photo = await fake.prepare(file)
      return { tried: fake.photos().map(({ quality }) => quality), sent: photo.blob.size }
    }
    expect(await qualities(PART_SIZE / 0.8)).toEqual({ tried: [0.8], sent: PART_SIZE })
    expect((await qualities(PART_SIZE / 0.73)).tried).toEqual([0.8, 0.72])
    const least = await qualities(PART_SIZE / 0.69)
    expect(least.tried).toEqual([0.8, 0.72, 0.68])
    expect(least.sent).toBeLessThanOrEqual(PART_SIZE)
    const big = await qualities(PART_SIZE * 2)
    expect(big).toEqual({ tried: [0.8, 0.72, 0.68], sent: Math.ceil(PART_SIZE * 2 * 0.8) })
    // A screenshot's text comes first.
    expect((await qualities(PART_SIZE / 0.73, picture("image/jpeg"))).tried).toEqual([0.8])
  })

  it("is the file itself when a copy would not be smaller and there is nothing to take out", async () => {
    const size = { width: 1000, height: 1000 }
    for (const type of ["image/jpeg", "image/png"]) {
      const file = picture(type)
      expect(await codecFor(size).prepare(file)).toMatchObject({ kind: "photo", blob: file, mimeType: type, width: 1000, height: 1000 })
      // The copy is smaller, or smaller on every side.
      expect((await codecFor(size, { bytesPerPixel: 0 }).prepare(file)).blob).not.toBe(file)
      expect((await codecFor({ width: 3000, height: 3000 }).prepare(file)).blob).not.toBe(file)
    }
    for (const file of [picture("image/jpeg", camera), picture("image/png", png(chunk("tEXt", ascii("Author\0Ada")))), picture("image/webp")]) {
      expect((await codecFor(size).prepare(file)).blob).not.toBe(file)
    }
  })

  it("comes with a tiny JPEG, unless the browser cannot make one", async () => {
    const fake = codecFor({ width: 4000, height: 1000 })
    const photo = await fake.prepare(picture("image/png"))
    expect(fake.encodes.at(-1)).toEqual({ width: 40, height: 10, type: "image/jpeg", quality: 0.5 })
    expect(photo.kind === "photo" && photo.tinyPreview?.length).toBeGreaterThan(0)
  })
})

describe("an image that is not shown as a photo", () => {
  it("is too thin or too tiny (the Mac's rule)", () => {
    expect([[49, 49], [2100, 100], [100, 2001]].map(([width, height]) => sendsAsFile(width!, height!))).toEqual([true, true, true])
    expect([[50, 49], [2000, 100], [50, 50]].map(([width, height]) => sendsAsFile(width!, height!))).toEqual([false, false, false])
  })

  it("goes as its own file, without what says where, when and with what it was taken", async () => {
    const cases = [
      codecFor({ width: 4200, height: 200 }),
      codecFor({ width: 40, height: 30 }),
      // Nothing this browser draws, as Chrome with an HEIC.
      codecFor(undefined),
      // An engine that encodes another type than asked.
      codecFor({ width: 800, height: 600 }, { encodesAs: "image/bmp" }),
    ]
    for (const fake of cases) {
      const prepared = await fake.prepare(picture("image/jpeg", camera))
      expect(prepared.kind).toBe("file")
      expect(Array.from(new Uint8Array(await prepared.blob.arrayBuffer()))).toEqual(jpeg())
      expect(prepared.blob.type).toBe("image/jpeg")
      const plain = picture("image/jpeg")
      expect(await fake.prepare(plain)).toEqual({ kind: "file", blob: plain })
      expect(fake.open()).toBe(0)
    }
  })

  it("is one that would stop moving", async () => {
    const frames = png(chunk("acTL", [0, 0, 0, 2, 0, 0, 0, 0]))
    const webp = [...ascii("RIFF"), 22, 0, 0, 0, ...ascii("WEBPVP8X"), 10, 0, 0, 0, 0x02, ...Array<number>(9).fill(0)]
    for (const moving of [picture("image/gif", ascii("GIF89a")), picture("image/png", frames), picture("image/webp", webp)]) {
      expect(await codecFor({ width: 800, height: 600 }).prepare(moving)).toEqual({ kind: "file", blob: moving })
    }
  })
})
