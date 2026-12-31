/**
 * The main colors of an emoji, read from its own picture: red for a heart,
 * yellow and blue for tears of joy (Mac `EmojiPalette`). For the specks a
 * reaction throws off as it lands.
 */

import { EMOJI_FONT_STACK } from "./font"

export type Rgb = readonly [red: number, green: number, blue: number]

const grays: readonly Rgb[] = [
  [140, 150, 163],
  [186, 194, 201],
]

const SIDE = 32
/** Hues are counted in steps of 15 degrees. */
const BINS = 24

const mix = (color: Rgb, white: number): Rgb => {
  const channel = (value: number) => Math.round(value + (255 - value) * white)
  return [channel(color[0]), channel(color[1]), channel(color[2])]
}

/** Half way to white: how a color shows on the accent color of an own bubble. */
export const lightened = (color: Rgb): Rgb => mix(color, 0.5)

export const cssColor = (color: Rgb): string => `rgb(${color.join(" ")})`

const fromHsb = (hue: number, saturation: number, brightness: number): Rgb => {
  const channel = (offset: number) => {
    const k = (offset + hue / 60) % 6
    return Math.round(255 * (brightness - brightness * saturation * Math.max(0, Math.min(k, 4 - k, 1))))
  }
  return [channel(5), channel(3), channel(1)]
}

/**
 * One to three colors of a picture's RGBA pixels, the strongest first, and a
 * lighter tint when there is only one. A black, white or gray one gives grays.
 */
export const paletteOf = (pixels: ArrayLike<number>): readonly Rgb[] => {
  const bins = Array.from({ length: BINS }, () => ({ weight: 0, x: 0, y: 0, saturation: 0, brightness: 0 }))
  let opaque = 0
  let colored = 0
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    if (pixels[index + 3]! <= 127) continue
    opaque += 1
    const red = pixels[index]! / 255
    const green = pixels[index + 1]! / 255
    const blue = pixels[index + 2]! / 255
    const brightness = Math.max(red, green, blue)
    const range = brightness - Math.min(red, green, blue)
    const saturation = brightness > 0 ? range / brightness : 0
    if (saturation <= 0.35 || brightness <= 0.35) continue
    colored += 1
    const sector =
      brightness === red ? (green - blue) / range : brightness === green ? (blue - red) / range + 2 : (red - green) / range + 4
    const hue = (sector * 60 + 360) % 360
    const bin = bins[Math.floor((hue / 360) * BINS) % BINS]!
    const weight = saturation * brightness
    const angle = (hue * Math.PI) / 180
    bin.weight += weight
    bin.x += Math.cos(angle) * weight
    bin.y += Math.sin(angle) * weight
    bin.saturation += saturation * weight
    bin.brightness += brightness * weight
  }
  if (colored <= opaque * 0.12) return grays

  const total = bins.reduce((sum, bin) => sum + bin.weight, 0)
  const colors: Rgb[] = []
  while (colors.length < 3) {
    const peak = bins.reduce((best, bin, index) => (bin.weight > bins[best]!.weight ? index : best), 0)
    const near = [(peak + BINS - 1) % BINS, peak, (peak + 1) % BINS].map((index) => bins[index]!)
    const sum = (key: "weight" | "x" | "y" | "saturation" | "brightness") => near.reduce((value, bin) => value + bin[key], 0)
    const weight = sum("weight")
    if (weight <= total * 0.035) break
    const hue = ((Math.atan2(sum("y"), sum("x")) * 180) / Math.PI + 360) % 360
    const brightness = sum("brightness") / weight
    // Shading dulls an average; a speck this small needs a clearer color.
    colors.push(fromHsb(hue, Math.min(1, (sum("saturation") / weight) * 1.1), brightness + (1 - brightness) * 0.5))
    for (const bin of near) Object.assign(bin, { weight: 0, x: 0, y: 0, saturation: 0, brightness: 0 })
  }
  return colors.length === 1 ? [colors[0]!, lightened(colors[0]!)] : colors
}

const cache = new Map<string, readonly Rgb[]>()

const draw = (emoji: string): ArrayLike<number> | undefined => {
  const canvas = document.createElement("canvas")
  canvas.width = SIDE
  canvas.height = SIDE
  const context = canvas.getContext("2d", { willReadFrequently: true })
  if (!context) return undefined
  context.font = `${SIDE * 0.75}px ${EMOJI_FONT_STACK}`
  context.textAlign = "center"
  context.textBaseline = "middle"
  context.fillText(emoji, SIDE / 2, SIDE / 2)
  return context.getImageData(0, 0, SIDE, SIDE).data
}

/** The colors of an emoji as this device draws it. Read once per emoji. */
export const emojiPalette = (emoji: string): readonly Rgb[] => {
  let colors = cache.get(emoji)
  if (!colors) {
    const pixels = draw(emoji)
    colors = pixels ? paletteOf(pixels) : grays
    cache.set(emoji, colors)
  }
  return colors
}
