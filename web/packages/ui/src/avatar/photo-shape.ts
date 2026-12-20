/**
 * Which avatar photos are cutouts: a character or a logo on a transparent
 * background. The Apple apps show these whole instead of cropped to a circle
 * (`AvatarPhotoShape` in apple/InlineKit/Sources/InlineAvatarCore); the rule
 * and its numbers are the same here.
 */

/** Photos are sampled on a grid of this many pixels a side. */
export const PHOTO_SAMPLE_SIDE = 32
/** A little inside the circle, so the soft edge of a photo already cropped to one is not a hole. */
const CIRCLE_RADIUS = 0.46
/** Specks and stray pixels don't make a photo a cutout. */
const MINIMUM_HOLE_FRACTION = 0.01

/** Whether part of the circle the photo would be cropped to is see-through. `rgba` is a full sample. */
export const hasHoleInCircle = (rgba: ArrayLike<number>): boolean => {
  const center = PHOTO_SAMPLE_SIDE / 2
  const radius = PHOTO_SAMPLE_SIDE * CIRCLE_RADIUS
  let inCircle = 0
  let holes = 0
  for (let y = 0; y < PHOTO_SAMPLE_SIDE; y++) {
    for (let x = 0; x < PHOTO_SAMPLE_SIDE; x++) {
      if (Math.hypot(x + 0.5 - center, y + 0.5 - center) > radius) continue
      inCircle += 1
      if (rgba[(y * PHOTO_SAMPLE_SIDE + x) * 4 + 3]! < 128) holes += 1
    }
  }
  return holes >= inCircle * MINIMUM_HOLE_FRACTION
}

const LIMIT = 2048
/** By URL, so a photo seen before has its shape on the first frame. */
const cutouts = new Map<string, boolean>()

export const isKnownCutout = (src: string): boolean => cutouts.get(src) === true

let canvas: CanvasRenderingContext2D | null | undefined

/**
 * Reads a loaded photo's shape. False when its pixels can't be read: a photo
 * loaded without CORS, or a document without a 2D canvas.
 */
export const detectCutout = async (image: HTMLImageElement, src: string): Promise<boolean> => {
  const known = cutouts.get(src)
  if (known !== undefined) return known
  let isCutout = false
  try {
    // Decodes off the main thread; drawing an undecoded photo would decode it here.
    await image.decode()
    if (canvas === undefined) {
      const element = document.createElement("canvas")
      element.width = PHOTO_SAMPLE_SIDE
      element.height = PHOTO_SAMPLE_SIDE
      canvas = element.getContext("2d", { willReadFrequently: true })
    }
    if (!canvas) return false
    const side = Math.min(image.naturalWidth, image.naturalHeight)
    const left = (image.naturalWidth - side) / 2
    const top = (image.naturalHeight - side) / 2
    canvas.clearRect(0, 0, PHOTO_SAMPLE_SIDE, PHOTO_SAMPLE_SIDE)
    canvas.drawImage(image, left, top, side, side, 0, 0, PHOTO_SAMPLE_SIDE, PHOTO_SAMPLE_SIDE)
    isCutout = hasHoleInCircle(canvas.getImageData(0, 0, PHOTO_SAMPLE_SIDE, PHOTO_SAMPLE_SIDE).data)
  } catch {
    return false
  }
  if (cutouts.size >= LIMIT) {
    // Drop the oldest entry; Map iteration is insertion order.
    const oldest = cutouts.keys().next()
    if (!oldest.done) cutouts.delete(oldest.value)
  }
  cutouts.set(src, isCutout)
  return isCutout
}
