import {
  CAMERA_PHOTO_MAX_SIDE,
  GRAPHIC_PHOTO_MAX_SIDE,
  ONE_PART_PHOTO_QUALITIES,
  PART_SIZE,
  PHOTO_QUALITY,
  TINY_PREVIEW_MAX_DIMENSION,
  TINY_PREVIEW_QUALITY,
} from "../constants"
import { isAnimated, namesCamera, withoutMetadata } from "../metadata"

export type PreparedImage =
  | {
    readonly kind: "photo"
    readonly blob: Blob
    /** The server takes only these two as photos. */
    readonly mimeType: PhotoType
    readonly width: number
    readonly height: number
    /** Some part of it is see-through. */
    readonly transparent: boolean
    /** A tiny JPEG for the optimistic row's first frame. */
    readonly tinyPreview?: Uint8Array
  }
  /** Not shown as a photo (too thin, too small, animated, or nothing this browser can draw): the file itself. */
  | { readonly kind: "file"; readonly blob: Blob }

export type PhotoType = "image/jpeg" | "image/png"

/** Makes a picked image ready to send. Whatever comes back says nothing of where, when or with what it was taken. */
export interface ImagePreparer {
  prepareImage(file: Blob): Promise<PreparedImage>
}

export type DecodedImage = {
  readonly width: number
  readonly height: number
  close(): void
}

export type DrawnImage = {
  /** Whether some pixel is see-through: its alpha is under `below`, by default under 255 (opaque). */
  isTransparent(below?: number): boolean
  /** A JPEG has no transparency: what is see-through is white in it. */
  encode(type: PhotoType, quality?: number): Promise<Blob>
}

/** The platform part: decode, draw and encode. Workers in browsers have it; Node does not. */
export interface ImageCodec {
  decode(file: Blob): Promise<DecodedImage | undefined>
  /** The image at this size, upright. */
  draw(image: DecodedImage, width: number, height: number): DrawnImage
}

/**
 * Too thin or too tiny to show as a photo (the server refuses a photo with
 * sides over 20 to 1). `MediaSendPreparation.shouldSendAsDocument`.
 */
export const sendsAsFile = (width: number, height: number): boolean =>
  Math.max(width, height) / Math.min(width, height) > 20 || (width < 50 && height < 50)

/**
 * Whether some part of the picture is see-through, such as a logo's
 * background. The server's rule (`photoTransparency.ts`), so a photo looks the
 * same before and after it is sent: some cell of a 32 by 32 grid over it is
 * more than half clear, which stray pixels and soft edges are not.
 */
const showsThrough = (codec: ImageCodec, image: DecodedImage) => codec.draw(image, 32, 32).isTransparent(128)

const within = (image: DecodedImage, maxSide: number) => {
  const scale = Math.min(1, maxSide / Math.max(image.width, image.height))
  return { width: Math.max(1, Math.round(image.width * scale)), height: Math.max(1, Math.round(image.height * scale)) }
}

/**
 * Image preparation over a codec, by the Mac's rules
 * (`MediaSendPreparation.swift`): sized for what the photo shows, a JPEG
 * unless some of it is see-through. The logic is here and tested with a fake
 * codec; the codec is the only platform code.
 */
export const createImagePreparer = (codec: ImageCodec): ImagePreparer => ({
  async prepareImage(file) {
    const image = (await isAnimated(file)) ? undefined : await codec.decode(file).catch(() => undefined)
    try {
      const photo = image && !sendsAsFile(image.width, image.height) ? await preparePhoto(codec, file, image).catch(() => undefined) : undefined
      return photo ?? { kind: "file", blob: await withoutMetadata(file) }
    } finally {
      image?.close()
    }
  },
})

const preparePhoto = async (codec: ImageCodec, file: Blob, image: DecodedImage): Promise<PreparedImage | undefined> => {
  const camera = await namesCamera(file)
  const { width, height } = within(image, camera ? CAMERA_PHOTO_MAX_SIDE : GRAPHIC_PHOTO_MAX_SIDE)
  const drawn = codec.draw(image, width, height)
  const hasAlpha = file.type !== "image/jpeg" && drawn.isTransparent()
  const mimeType: PhotoType = hasAlpha ? "image/png" : "image/jpeg"
  let blob = await drawn.encode(mimeType, mimeType === "image/jpeg" ? PHOTO_QUALITY : undefined)
  // Engines differ in what a canvas returns: never trust the requested type.
  if (blob.type !== mimeType) return undefined
  if (camera && mimeType === "image/jpeg" && blob.size > PART_SIZE) {
    for (const quality of ONE_PART_PHOTO_QUALITIES) {
      const smaller = await drawn.encode(mimeType, quality)
      if (smaller.size > PART_SIZE) continue
      blob = smaller
      break
    }
  }
  const tinyPreview = await makeTinyPreview(codec, image)
  // Web only: a file that is no larger than the copy, is within its size and has nothing to hide goes as it is.
  const itself =
    width === image.width &&
    height === image.height &&
    file.size <= blob.size &&
    (file.type === "image/jpeg" || file.type === "image/png") &&
    (await withoutMetadata(file)) === file
  return {
    kind: "photo",
    blob: itself ? file : blob,
    mimeType: itself ? (file.type as PhotoType) : mimeType,
    width,
    height,
    transparent: hasAlpha && showsThrough(codec, image),
    ...(tinyPreview ? { tinyPreview } : {}),
  }
}

const makeTinyPreview = async (codec: ImageCodec, image: DecodedImage): Promise<Uint8Array | undefined> => {
  const { width, height } = within(image, TINY_PREVIEW_MAX_DIMENSION)
  const blob = await codec.draw(image, width, height).encode("image/jpeg", TINY_PREVIEW_QUALITY).catch(() => undefined)
  return blob?.type === "image/jpeg" ? new Uint8Array(await blob.arrayBuffer()) : undefined
}

/** The browser codec: `createImageBitmap` and `OffscreenCanvas`, both available in dedicated workers. */
export const browserImageCodec: ImageCodec = {
  async decode(file) {
    if (typeof createImageBitmap !== "function") return undefined
    return await createImageBitmap(file, { imageOrientation: "from-image" })
  },
  draw(image, width, height) {
    const canvas = new OffscreenCanvas(width, height)
    // Its pixels are read back below, by us or by the encoder.
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (!context) throw new Error("No 2D context")
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = "high"
    context.drawImage(image as ImageBitmap, 0, 0, width, height)
    return {
      isTransparent(below = 255) {
        // In bands: the whole image at once would be tens of megabytes.
        for (let top = 0; top < height; top += 256) {
          const { data } = context.getImageData(0, top, width, Math.min(256, height - top))
          for (let alpha = 3; alpha < data.length; alpha += 4) if (data[alpha]! < below) return true
        }
        return false
      },
      encode(type, quality) {
        if (type === "image/jpeg") {
          context.globalCompositeOperation = "destination-over"
          context.fillStyle = "#fff"
          context.fillRect(0, 0, width, height)
        }
        return canvas.convertToBlob({ type, ...(quality !== undefined ? { quality } : {}) })
      },
    }
  },
}

export const browserImagePreparer: ImagePreparer = createImagePreparer(browserImageCodec)
