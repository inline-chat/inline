/**
 * Which avatar photos are transparent, such as a character or a logo. The Apple
 * apps show these whole instead of cropped to a circle (`AvatarPhotoShape` in
 * apple/InlineKit/Sources/InlineAvatarCore). The server usually says
 * (`UserProfilePhoto.transparent`); this reads the pixels when it doesn't, by
 * the same rule.
 */

/** Photos are sampled on a grid of this many pixels a side. */
export const PHOTO_SAMPLE_SIDE = 32

/**
 * Whether some part of a photo is see-through. `rgba` is a sample of all of it;
 * stray pixels and hairline edges are averaged away by the sampling.
 */
export const isTransparentSample = (rgba: ArrayLike<number>): boolean => {
  for (let index = 3; index < rgba.length; index += 4) {
    if (rgba[index]! < 128) return true
  }
  return false
}

const LIMIT = 2048
/** Transparent or not, by URL, so a photo seen before has its shape on the first frame. */
const shapes = new Map<string, boolean>()

export const isKnownTransparent = (src: string): boolean => shapes.get(src) === true

let canvas: CanvasRenderingContext2D | null | undefined

/**
 * Reads whether a loaded photo is transparent. False when its pixels can't be read: a photo
 * loaded without CORS, or a document without a 2D canvas.
 */
export const detectTransparency = async (image: HTMLImageElement, src: string): Promise<boolean> => {
  const known = shapes.get(src)
  if (known !== undefined) return known
  let transparent = false
  try {
    // Decodes off the main thread; drawing an undecoded photo would decode it here.
    await image.decode()
    if (canvas === undefined) {
      const element = document.createElement("canvas")
      element.width = PHOTO_SAMPLE_SIDE
      element.height = PHOTO_SAMPLE_SIDE
      canvas = element.getContext("2d", { willReadFrequently: true })
      if (canvas) {
        // Averages each cell, as sharp on the server and Core Graphics on Apple do. The default
        // "low" samples a few pixels, so a small hole in a large photo could read as transparent.
        canvas.imageSmoothingEnabled = true
        canvas.imageSmoothingQuality = "high"
      }
    }
    if (!canvas) return false
    canvas.clearRect(0, 0, PHOTO_SAMPLE_SIDE, PHOTO_SAMPLE_SIDE)
    canvas.drawImage(image, 0, 0, PHOTO_SAMPLE_SIDE, PHOTO_SAMPLE_SIDE)
    transparent = isTransparentSample(canvas.getImageData(0, 0, PHOTO_SAMPLE_SIDE, PHOTO_SAMPLE_SIDE).data)
  } catch {
    return false
  }
  if (shapes.size >= LIMIT) {
    // Drop the oldest entry; Map iteration is insertion order.
    const oldest = shapes.keys().next()
    if (!oldest.done) shapes.delete(oldest.value)
  }
  shapes.set(src, transparent)
  return transparent
}
