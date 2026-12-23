import { describe, expect, test } from "bun:test"
import { gzipSync } from "node:zlib"
import { join } from "node:path"
import sharp from "sharp"
import { prepareSticker } from "./prepare"
import { prepareStickerInProcess } from "./prepareInProcess"
import { StickerFileError, readWebm } from "./webm"

const webm = async () => new Uint8Array(await Bun.file(join(import.meta.dir, "fixtures/alpha.webm")).arrayBuffer())

/** A red circle that grows from nothing, as Lottie. */
const lottie = ({ frames = 30, rate = 30 } = {}) => new Uint8Array(gzipSync(JSON.stringify({
  v: "5.5.7", fr: rate, ip: 0, op: frames, w: 512, h: 512, ddd: 0, assets: [],
  layers: [{
    ddd: 0, ind: 1, ty: 4, sr: 1, ip: 0, op: frames, st: 0, bm: 0, ao: 0,
    ks: {
      o: { a: 0, k: 100 }, r: { a: 0, k: 0 }, p: { a: 0, k: [256, 256, 0] }, a: { a: 0, k: [0, 0, 0] },
      s: { a: 1, k: [
        { t: 0, s: [0, 0, 100], i: { x: [0.5, 0.5, 0.5], y: [1, 1, 1] }, o: { x: [0.5, 0.5, 0.5], y: [0, 0, 0] } },
        { t: frames - 1, s: [100, 100, 100] },
      ] },
    },
    shapes: [{ ty: "gr", nm: "g", it: [
      { ty: "el", nm: "e", p: { a: 0, k: [0, 0] }, s: { a: 0, k: [400, 400] } },
      { ty: "fl", nm: "f", c: { a: 0, k: [1, 0, 0, 1] }, o: { a: 0, k: 100 }, r: 1 },
      { ty: "tr", p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] }, r: { a: 0, k: 0 }, o: { a: 0, k: 100 } },
    ] }],
  }],
})))

const pixelAt = async (image: Uint8Array, x: number, y: number) => {
  const { data, info } = await sharp(image).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return [...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4)]
}

const failure = async (source: Uint8Array) => {
  const error = await prepareSticker(source).catch((thrown: unknown) => thrown)
  expect(error).toBeInstanceOf(StickerFileError)
  return (error as StickerFileError).message
}

describe("prepareSticker", () => {
  test("keeps a WebM as it came and makes a still with its transparency", async () => {
    const source = await webm()
    const prepared = await prepareSticker(source)
    expect(prepared).toMatchObject({ format: "webm", width: 512, height: 512 })
    expect(prepared.file).toEqual(source)
    expect((await pixelAt(prepared.still, 0, 0))[3]).toBe(0)
    expect((await pixelAt(prepared.still, 256, 256))[3]).toBeGreaterThan(200)
  })

  test("keeps a Lottie as it came and skips its empty first frames for the still", async () => {
    const source = lottie()
    const prepared = await prepareSticker(source)
    expect(prepared).toMatchObject({ format: "lottie", width: 512, height: 512 })
    expect(prepared.file).toEqual(source)
    const [red, green, blue, alpha] = await pixelAt(prepared.still, 256, 256)
    expect([red! > 240, green! < 15, blue! < 15, alpha]).toEqual([true, true, true, 255])
    expect((await pixelAt(prepared.still, 2, 2))[3]).toBe(0)
  })

  test("scales a picture down, drops its camera details, and keeps transparency", async () => {
    const source = await sharp({ create: { width: 1024, height: 512, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 0.5 } } })
      .withExif({ IFD0: { Artist: "someone" } }).png().toBuffer()
    const prepared = await prepareSticker(source)
    expect(prepared).toMatchObject({ format: "still", width: 512, height: 256 })
    const metadata = await sharp(prepared.file).metadata()
    expect([metadata.format, metadata.exif, metadata.hasAlpha]).toEqual(["webp", undefined, true])
  })

  test("turns a GIF into an animated WebP", async () => {
    const frame = (r: number) => sharp({ create: { width: 64, height: 64, channels: 4, background: { r, g: 0, b: 0, alpha: 1 } } }).png().toBuffer()
    const source = await sharp([await frame(0), await frame(255)], { join: { animated: true } }).gif({ delay: [100, 100] }).toBuffer()
    const prepared = await prepareSticker(source)
    expect(prepared).toMatchObject({ format: "animated_webp", width: 64, height: 64 })
    expect((await sharp(prepared.file, { animated: true }).metadata()).pages).toBe(2)
  })

  test("keeps an animated WebP that already fits", async () => {
    const frame = (r: number) => sharp({ create: { width: 64, height: 48, channels: 4, background: { r, g: 0, b: 0, alpha: 1 } } }).png().toBuffer()
    const source = new Uint8Array(await sharp([await frame(0), await frame(255)], { join: { animated: true } }).webp({ delay: [100, 100] }).toBuffer())
    const prepared = await prepareSticker(source)
    expect(prepared).toMatchObject({ format: "animated_webp", width: 64, height: 48 })
    expect(prepared.file).toEqual(source)
    expect(await pixelAt(prepared.still, 32, 24)).toEqual([0, 0, 0, 255])
  })

  test("refuses files that can't be stickers", async () => {
    expect(await failure(new Uint8Array())).toContain("10 MB")
    expect(await failure(new TextEncoder().encode("hello"))).toContain("can't be a sticker")
    expect(await failure(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>"))).toContain("can't be a sticker")
    expect(await failure(new Uint8Array(gzipSync("not lottie")))).toContain("animation")
    expect(await failure(new Uint8Array(gzipSync(Buffer.alloc(9 * 1024 * 1024))))).toContain("damaged")
    expect(await failure(lottie({ frames: 660, rate: 60 }))).toContain("10 seconds")
    expect(await failure((await webm()).slice(0, 5000))).toContain("damaged")
  })

  test("refuses a long animation that would fill the memory, and one too thin to have a still", async () => {
    // Neighbours differ, or the encoder joins them.
    const [red, blue] = await Promise.all(["red", "blue"].map((background) =>
      sharp({ create: { width: 512, height: 512, channels: 4, background } }).png().toBuffer()))
    const frames = Array.from({ length: 250 }, (_, at) => at % 2 ? red! : blue!)
    const file = new Uint8Array(await sharp(frames, { join: { animated: true } })
      .webp({ delay: frames.map(() => 20), effort: 0, quality: 20 }).toBuffer())
    const { pages } = await sharp(file).metadata()
    expect(pages).toBeGreaterThan(244)
    expect(await failure(file)).toContain("too large")
    const thin = await sharp({ create: { width: 1000, height: 40, channels: 4, background: "red" } }).png().toBuffer()
    expect(await failure(new Uint8Array(thin))).toContain("long and thin")
  })

  test("survives a damaged video stream", async () => {
    const source = await webm()
    const { frames } = readWebm(source, { maxFrames: 600 })
    // Overwrites the inside of a frame, so the container still reads.
    const broken = source.slice()
    const start = frames[3]!.color.byteOffset - source.byteOffset
    broken.fill(0xff, start, start + frames[3]!.color.length)
    expect(await prepareSticker(broken).then(() => "read", (error: unknown) => error instanceof StickerFileError)).not.toBe(false)
  })
})

describe("prepareStickerInProcess", () => {
  test("gives what prepareSticker gives", async () => {
    const source = lottie()
    const [here, there] = await Promise.all([prepareSticker(source), prepareStickerInProcess(source)])
    expect({ ...there, file: new Uint8Array(there.file), still: new Uint8Array(there.still) })
      .toEqual({ ...here, file: new Uint8Array(here.file), still: new Uint8Array(here.still) })
  })

  test("says what is wrong with a bad file", async () => {
    await expect(prepareStickerInProcess(new TextEncoder().encode("hello"))).rejects.toBeInstanceOf(StickerFileError)
  })
})
