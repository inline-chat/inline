import { isAbsolute, resolve } from "node:path"
import sharp, { type Metadata, type Sharp, type SharpOptions } from "sharp"
import lottieWasm from "./wasm/tlottie.wasm" with { type: "file" }
import vp9Wasm from "./wasm/vp9.wasm" with { type: "file" }
import {
  MAX_FRAMES,
  MAX_STICKER_MS,
  PROBE_SIDE,
  STICKER_SIDE,
  coverage,
  drawLottieSticker,
  drawVideoSticker,
  stillFrameIndex,
  type Picture,
} from "./animation"
import { MAX_STICKER_SOURCE_BYTES } from "./limits"
import { StickerFileError } from "./webm"

export type StickerFileFormat = "still" | "animated_webp" | "lottie" | "webm"

export type PreparedSticker = {
  format: StickerFileFormat
  width: number
  height: number
  /** What clients play. */
  file: Uint8Array
  /** PNG for clients without packs, and for notifications. */
  still: Uint8Array
}

/** Animations are stored as they came, so these bound what clients download. */
const MAX_ANIMATION_BYTES = 512 * 1024
const MAX_WEBP_BYTES = 1024 * 1024
/** Width times height times frames, as decoded: about 256 MB. */
const MAX_DECODED_PIXELS = 64_000_000
/** Photos are stored up to this shape, and every sticker has one. */
const MAX_ASPECT_RATIO = 20

const wasm = async (path: string) =>
  new WebAssembly.Module(await Bun.file(isAbsolute(path) ? path : resolve(import.meta.dir, path)).arrayBuffer())

/** Checks a sticker file of any kind and returns what is stored for it. */
export async function prepareSticker(source: Uint8Array): Promise<PreparedSticker> {
  const prepared = await prepareFile(source)
  if (Math.max(prepared.width, prepared.height) > MAX_ASPECT_RATIO * Math.min(prepared.width, prepared.height)) {
    throw new StickerFileError("The sticker is too long and thin")
  }
  return prepared
}

async function prepareFile(source: Uint8Array): Promise<PreparedSticker> {
  if (!source.length || source.length > MAX_STICKER_SOURCE_BYTES) throw new StickerFileError("The file is larger than 10 MB")
  const isLottie = source[0] === 0x1f && source[1] === 0x8b
  const isWebm = source[0] === 0x1a && source[1] === 0x45 && source[2] === 0xdf && source[3] === 0xa3
  if (!isLottie && !isWebm) return prepareImage(source)

  if (source.length > MAX_ANIMATION_BYTES) throw new StickerFileError("The animation is larger than 512 KB")
  const picture = isLottie
    ? drawLottieSticker(await wasm(lottieWasm), source)
    : drawVideoSticker(await wasm(vp9Wasm), source)
  return {
    format: isLottie ? "lottie" : "webm",
    width: picture.width,
    height: picture.height,
    file: source,
    still: await png(rawImage(picture)),
  }
}

async function prepareImage(source: Uint8Array): Promise<PreparedSticker> {
  const read = (options: SharpOptions = {}) =>
    sharp(source, { limitInputPixels: MAX_DECODED_PIXELS, failOn: "error", ...options })
  let metadata: Metadata
  try {
    metadata = await read().metadata()
  } catch {
    throw new StickerFileError("This kind of file can't be a sticker")
  }
  if (!["webp", "png", "gif", "jpeg"].includes(metadata.format ?? "")) {
    throw new StickerFileError("This kind of file can't be a sticker")
  }
  // Kept byte for byte when it already is what clients play and carries no camera or author details.
  const fits = metadata.format === "webp" && !metadata.exif && !metadata.xmp && !metadata.icc &&
    (metadata.width ?? Infinity) <= STICKER_SIDE && (metadata.pageHeight ?? metadata.height ?? Infinity) <= STICKER_SIDE
  const box = { width: STICKER_SIDE, height: STICKER_SIDE, fit: "inside", withoutEnlargement: true } as const

  try {
    if ((metadata.pages ?? 1) < 2) {
      const upright = await read().rotate().resize(box).png().toBuffer()
      const { data, info } = await sharp(upright).webp({ quality: 90, alphaQuality: 100, effort: 5 })
        .toBuffer({ resolveWithObject: true })
      return {
        format: "still",
        width: info.width,
        height: info.height,
        file: fits && source.length < data.length ? source : data,
        still: await png(sharp(upright)),
      }
    }

    const duration = (metadata.delay ?? []).reduce((sum, delay) => sum + delay, 0)
    if (duration > MAX_STICKER_MS) throw new StickerFileError("The animation is longer than 10 seconds")
    if (metadata.pages! > MAX_FRAMES) throw new StickerFileError("The animation has too many frames")
    let width = metadata.width ?? 0
    let height = metadata.pageHeight ?? metadata.height ?? 0
    let file = fits && source.length <= MAX_WEBP_BYTES ? source : undefined
    for (const { side, quality } of [{ side: STICKER_SIDE, quality: 80 }, { side: 384, quality: 70 }, { side: 256, quality: 60 }]) {
      if (file) break
      const { data, info } = await read({ animated: true })
        .resize({ ...box, width: side, height: side })
        .webp({ quality, effort: 3, loop: 0 })
        .toBuffer({ resolveWithObject: true })
      if (data.length > MAX_WEBP_BYTES) continue
      width = info.width
      height = info.pageHeight ?? info.height
      file = data
    }
    if (!file) throw new StickerFileError("The animation is too large for a sticker")

    // Looked at small and then only the chosen frame in full, so a long animation doesn't fill the memory.
    const frames = await sharp(file, { animated: true, limitInputPixels: MAX_DECODED_PIXELS })
      .resize({ width: PROBE_SIDE, height: PROBE_SIDE, fit: "fill" }).ensureAlpha().raw().toBuffer()
    const frameBytes = PROBE_SIDE * PROBE_SIDE * 4
    const coverages: number[] = []
    for (let at = 0; at + frameBytes <= frames.length; at += frameBytes) {
      coverages.push(coverage(frames.subarray(at, at + frameBytes), 1))
    }
    const still = await png(sharp(file, { page: stillFrameIndex(coverages) }))
    return { format: "animated_webp", width, height, file, still }
  } catch (error) {
    if (error instanceof StickerFileError) throw error
    throw new StickerFileError("The image is damaged or too large")
  }
}

const rawImage = (picture: Picture) =>
  sharp(picture.pixels, { raw: { width: picture.width, height: picture.height, channels: 4 } })

const png = (image: Sharp) => image.png({ palette: true, quality: 90, effort: 7 }).toBuffer()
