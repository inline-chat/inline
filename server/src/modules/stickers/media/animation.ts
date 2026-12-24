import { gunzipSync } from "node:zlib"
import { StickerFileError, readWebm } from "./webm"

// Checks an animated sticker by drawing every frame of it, and picks its still picture. Both renderers are
// WebAssembly that can reach nothing but the bytes handed to them, with a fresh instance for each file.

export type Picture = {
  width: number
  height: number
  /** Tightly packed RGBA, not premultiplied. */
  pixels: Uint8Array
}

export const STICKER_SIDE = 512
export const MAX_STICKER_MS = 10_000
export const MAX_FRAMES = (MAX_STICKER_MS / 1000) * 60
const MAX_LOTTIE_JSON_BYTES = 8 * 1024 * 1024
/** Lottie frames are checked at this size: enough to see what is drawn, and cheap. */
export const PROBE_SIDE = 64

type Vp9Exports = {
  memory: WebAssembly.Memory
  _initialize(): void
  vp9_alloc(size: number): number
  vp9_free(pointer: number): void
  vp9_decode(slot: number, pointer: number, size: number): number
  vp9_width(slot: number): number
  vp9_height(slot: number): number
  vp9_rgba(out: number, withAlpha: number): number
}

type LottieExports = {
  memory: WebAssembly.Memory
  tlottie_alloc(size: number): number
  tlottie_new(pointer: number, size: number): number
  tlottie_width(handle: number): number
  tlottie_height(handle: number): number
  tlottie_frame_rate(handle: number): number
  tlottie_frame_count(handle: number): number
  tlottie_render(handle: number, frame: number, width: number, height: number, antialias: number): number
}

/** A trap means the renderer met something it can't draw, which is the file's fault. */
function run<T>(what: string, work: () => T): T {
  try {
    return work()
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) {
      throw new StickerFileError(`The ${what} is damaged`)
    }
    throw error
  }
}

/** How much of a picture is drawn, from a grid of its pixels. */
export function coverage(pixels: Uint8Array, step: number): number {
  let sum = 0
  for (let i = 3; i < pixels.length; i += 4 * step) sum += pixels[i]!
  return sum
}

/**
 * The frame that stands for the sticker: the first one that shows nearly as much as any does. Many
 * animations open on an empty or half-drawn frame.
 */
export function stillFrameIndex(coverages: readonly number[]): number {
  const enough = Math.max(...coverages) * 0.9
  return Math.max(0, coverages.findIndex((value) => value >= enough))
}

export function drawVideoSticker(module: WebAssembly.Module, file: Uint8Array): Picture {
  const video = readWebm(file, { maxFrames: MAX_FRAMES })
  if (video.durationMs > MAX_STICKER_MS) throw new StickerFileError("The video is longer than 10 seconds")
  if (video.width > STICKER_SIDE || video.height > STICKER_SIDE) {
    throw new StickerFileError("The video is larger than 512 by 512")
  }
  let memory: WebAssembly.Memory
  const vp9 = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: {
      // Only seeds the C allocator; a fixed answer keeps results repeatable.
      random_get(pointer: number, size: number) {
        new Uint8Array(memory.buffer, pointer, size).fill(7)
        return 0
      },
    },
  }).exports as unknown as Vp9Exports
  memory = vp9.memory

  return run("video", () => {
    vp9._initialize()
    const size = video.width * video.height * 4
    const out = vp9.vp9_alloc(size)
    if (!out) throw new StickerFileError("The video needs too much memory")
    const decode = (slot: number, packet: Uint8Array) => {
      const pointer = vp9.vp9_alloc(packet.length)
      if (!pointer) throw new StickerFileError("The video needs too much memory")
      new Uint8Array(memory.buffer, pointer, packet.length).set(packet)
      const result = vp9.vp9_decode(slot, pointer, packet.length)
      vp9.vp9_free(pointer)
      if (result < 0) throw new StickerFileError("The video can't be decoded")
      return result === 1
    }

    let hasAlpha = false
    let best: { coverage: number; pixels: Uint8Array } | undefined
    let shownFrames = 0
    for (const frame of video.frames) {
      const shown = decode(0, frame.color)
      if (frame.alpha) hasAlpha = decode(1, frame.alpha) || hasAlpha
      if (!shown) continue
      shownFrames++
      if (vp9.vp9_width(0) !== video.width || vp9.vp9_height(0) !== video.height) {
        throw new StickerFileError("The video's size doesn't match its frames")
      }
      if (vp9.vp9_rgba(out, hasAlpha ? 1 : 0) !== 1) throw new StickerFileError("The video's transparency can't be read")
      const pixels = new Uint8Array(memory.buffer, out, size)
      const covered = coverage(pixels, 7)
      // Replaced only by a frame that shows clearly more, so the first of similar frames stays.
      if (!best || covered > best.coverage * 1.1) best = { coverage: covered, pixels: pixels.slice() }
    }
    if (!best || shownFrames < 1) throw new StickerFileError("The video has no frames")
    return { width: video.width, height: video.height, pixels: best.pixels }
  })
}

export function drawLottieSticker(module: WebAssembly.Module, file: Uint8Array): Picture {
  let json: Uint8Array
  try {
    json = gunzipSync(file, { maxOutputLength: MAX_LOTTIE_JSON_BYTES })
  } catch {
    throw new StickerFileError("The animation is damaged")
  }
  const lottie = new WebAssembly.Instance(module, {}).exports as unknown as LottieExports

  return run("animation", () => {
    const pointer = lottie.tlottie_alloc(json.length)
    if (!pointer) throw new StickerFileError("The animation needs too much memory")
    new Uint8Array(lottie.memory.buffer, pointer, json.length).set(json)
    const handle = lottie.tlottie_new(pointer, json.length)
    if (!handle) throw new StickerFileError("The animation can't be read")
    const rate = lottie.tlottie_frame_rate(handle)
    const count = lottie.tlottie_frame_count(handle)
    const natural = { width: lottie.tlottie_width(handle), height: lottie.tlottie_height(handle) }
    if (!(rate > 0) || !count || !natural.width || !natural.height) throw new StickerFileError("The animation is empty")
    if ((count / rate) * 1000 > MAX_STICKER_MS) throw new StickerFileError("The animation is longer than 10 seconds")
    if (count > MAX_FRAMES) throw new StickerFileError("The animation has too many frames")

    const draw = (frame: number, side: number): Picture => {
      const scale = side / Math.max(natural.width, natural.height)
      const width = Math.max(1, Math.round(natural.width * scale))
      const height = Math.max(1, Math.round(natural.height * scale))
      const pixels = lottie.tlottie_render(handle, frame, width, height, 1)
      if (!pixels) throw new StickerFileError("The animation can't be drawn")
      return { width, height, pixels: new Uint8Array(lottie.memory.buffer, pixels, width * height * 4).slice() }
    }
    const coverages: number[] = []
    for (let frame = 0; frame < count; frame++) coverages.push(coverage(draw(frame, PROBE_SIDE).pixels, 1))
    if (!Math.max(...coverages)) throw new StickerFileError("The animation shows nothing")
    return draw(stillFrameIndex(coverages), STICKER_SIDE)
  })
}
