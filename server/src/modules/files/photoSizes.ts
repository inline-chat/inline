import sharp from "sharp"
import { PHOTO_MAX_INPUT_PIXELS } from "@in/server/modules/files/metadata"

export type PhotoSizeBox<Type extends string = string> = { type: Type; box: number }

/**
 * Smaller versions of a message photo the server makes once, at publication, so viewers fetch
 * the size that fits their view instead of the full photo. Each box bounds the long edge, sized
 * from what the apps draw (points × screen scale):
 * - "e" 1280: portrait iOS bubbles (400 pt tall at 3x = 1200 px).
 * - "d" 800: macOS bubbles (320 pt at 2x), album cells, landscape iOS bubbles (280 pt at 3x,
 *   within the views' 8% upscale tolerance).
 * - "c" 320: thumbnails, replies, link previews, chat info grids.
 * The full photo ("f") stays for the viewer.
 */
export const DERIVED_PHOTO_SIZES = [
  { type: "e", box: 1280 },
  { type: "d", box: 800 },
  { type: "c", box: 320 },
] as const satisfies readonly PhotoSizeBox[]

export type DerivedPhotoSizeType = (typeof DERIVED_PHOTO_SIZES)[number]["type"]

export type RenderedPhotoSize<Type extends string = DerivedPhotoSizeType> = {
  type: Type
  bytes: Buffer
  width: number
  height: number
  mimeType: "image/jpeg" | "image/png"
}

const JPEG_QUALITY = 82

/**
 * Renders every derived size smaller than the photo, largest first. A size whose box is not
 * smaller than the photo's long edge is skipped, so nothing is upscaled and nothing duplicates
 * the original. Opaque photos become JPEG; photos with transparency stay PNG so stickers and
 * graphics keep their alpha. Sizes are rendered from the next larger rendered size, so the
 * original is decoded once (JPEG shrink-on-load makes that decode cheap).
 */
export async function renderPhotoSizes<Type extends string = DerivedPhotoSizeType>(
  input: Uint8Array,
  boxes: readonly PhotoSizeBox<Type>[] = DERIVED_PHOTO_SIZES as unknown as readonly PhotoSizeBox<Type>[],
): Promise<RenderedPhotoSize<Type>[]> {
  const header = await sharp(input, { limitInputPixels: PHOTO_MAX_INPUT_PIXELS }).metadata()
  // Orientation swaps the edges, not the long edge.
  const longEdge = Math.max(header.width ?? 0, header.height ?? 0)
  const wanted = [...boxes].sort((a, b) => b.box - a.box).filter((size) => size.box < longEdge)
  if (wanted.length === 0) return []
  const keepsAlpha = header.format === "png" && header.hasAlpha === true
  const rendered: RenderedPhotoSize<Type>[] = []
  let source: Uint8Array = input
  let sourceIsOriginal = true
  for (const size of wanted) {
    let pipeline = sharp(source, { limitInputPixels: PHOTO_MAX_INPUT_PIXELS })
    // Orientation applies once, from the original; rendered sizes are already upright.
    if (sourceIsOriginal) pipeline = pipeline.rotate()
    pipeline = pipeline
      .resize({ width: size.box, height: size.box, fit: "inside", withoutEnlargement: true })
      .keepIccProfile()
    const { data, info } = keepsAlpha
      ? await pipeline.png({ compressionLevel: 7 }).toBuffer({ resolveWithObject: true })
      : await pipeline.flatten({ background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality: JPEG_QUALITY, mozjpeg: false })
        .toBuffer({ resolveWithObject: true })
    if (info.width <= 0 || info.height <= 0) throw new Error(`Rendered photo size ${size.type} is empty`)
    rendered.push({
      type: size.type,
      bytes: data,
      width: info.width,
      height: info.height,
      mimeType: keepsAlpha ? "image/png" : "image/jpeg",
    })
    source = data
    sourceIsOriginal = false
  }
  return rendered
}
