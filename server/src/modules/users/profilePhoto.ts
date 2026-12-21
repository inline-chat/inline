import sharp from "sharp"
import { db } from "@in/server/db"
import type { Transaction } from "@in/server/db/types"
import { filePartHashes, files, photos, photoSizes, type DbFile, type DbNewUser } from "@in/server/db/schema"
import { getR2 } from "@in/server/libs/r2"
import { decrypt, encryptBinary } from "@in/server/modules/encryption/encryption"
import { PHOTO_MAX_INPUT_PIXELS } from "@in/server/modules/files/metadata"
import { FILES_PATH_PREFIX } from "@in/server/modules/files/path"
import { readFileBytes } from "@in/server/modules/files/readFileBytes"
import { isPhotoTransparent } from "@in/server/modules/files/photoTransparency"
import { generateStrippedThumbnail } from "@in/server/modules/files/strippedThumbnail"
import { FileTypes } from "@in/server/modules/files/types"
import { createFileObjectIdentity, uploadFileObject } from "@in/server/modules/files/uploadAFile"
import { toArrayBufferBackedBytes } from "@in/server/utils/arrayBuffer"
import { Log } from "@in/server/utils/log"

const log = new Log("modules/users/profilePhoto")

/**
 * Square sizes of a profile photo, sized from what the apps draw (points × screen scale):
 * - "a" 160: every list, message, sidebar and menu avatar (up to 53 pt at 3x, 80 pt at 2x).
 *   Always made, at the photo's own side when that is smaller, so every photo has a small size.
 * - "c" 320: chat info and profile headers (92 pt at 3x = 276 px).
 * - "d" 800: the viewer and the editor.
 * The original stays as "f". "c" and "d" mean the same boxes as message photo sizes.
 */
export const PROFILE_PHOTO_SIZES = [
  { type: "d", box: 800 },
  { type: "c", box: 320 },
  { type: "a", box: 160 },
] as const

export type ProfilePhotoSizeType = (typeof PROFILE_PHOTO_SIZES)[number]["type"]

/** Originals past this are refused rather than read whole into memory. */
export const PROFILE_PHOTO_MAX_ORIGINAL_BYTES = 30 * 1024 * 1024

const JPEG_QUALITY = 82

export type RenderedProfilePhotoSize = {
  type: ProfilePhotoSizeType
  bytes: Buffer
  side: number
  mimeType: "image/jpeg" | "image/png"
}

export type RenderedProfilePhoto = {
  sizes: RenderedProfilePhotoSize[]
  stripped: Buffer | null
  /** Format the sizes share: PNG only when the photo is transparent, so opaque ones stay small. */
  format: "jpeg" | "png"
  /** Any of the photo is see-through. */
  transparent: boolean
}

/** The largest size rendered; the square is never built bigger than this. */
const LARGEST_PROFILE_PHOTO_BOX = Math.max(...PROFILE_PHOTO_SIZES.map((size) => size.box))

/**
 * Center-crops the upright original to a square, or pads a transparent one into it, since the apps
 * show those whole instead of in a circle, and renders every profile size smaller than that square,
 * largest first, each from the one before it. "a" is always rendered. Sizes never upscale and never
 * duplicate the original's side, except "a" for originals of 160 px or less.
 *
 * The square is built at most at the largest size, since it is never stored: a wide logo padded to
 * its long side would otherwise take hundreds of MB, and more pixels than sharp then accepts.
 */
export async function renderProfilePhoto(input: Uint8Array): Promise<RenderedProfilePhoto> {
  const header = await sharp(input, { limitInputPixels: PHOTO_MAX_INPUT_PIXELS }).metadata()
  const width = header.width ?? 0
  const height = header.height ?? 0
  if (width <= 0 || height <= 0) throw new Error("Profile photo has no dimensions")

  // A photo whose pixels can't be read is cropped and flattened, so its sizes are opaque, as recorded.
  const transparent = header.hasAlpha === true && await isPhotoTransparent(input).catch((error) => {
    log.warn("Failed to read profile photo transparency", { error })
    return false
  })
  const mimeType = transparent ? "image/png" : "image/jpeg"
  // Orientation swaps the edges, not which is shorter.
  const side = transparent ? Math.max(width, height) : Math.min(width, height)
  const squareSide = Math.min(side, LARGEST_PROFILE_PHOTO_BOX)
  const square = await sharp(input, { limitInputPixels: PHOTO_MAX_INPUT_PIXELS })
    .rotate()
    .resize({
      width: squareSide,
      height: squareSide,
      fit: transparent ? "contain" : "cover",
      position: "centre",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .keepIccProfile()
    .png({ compressionLevel: 0 })
    .toBuffer()

  const sizes: RenderedProfilePhotoSize[] = []
  let source: Buffer = square
  for (const size of PROFILE_PHOTO_SIZES) {
    const target = size.type === "a" ? Math.min(size.box, side) : size.box
    if (size.type !== "a" && target >= side) continue
    let pipeline = sharp(source, { limitInputPixels: PHOTO_MAX_INPUT_PIXELS })
      .resize({ width: target, height: target, fit: "fill" })
      .keepIccProfile()
    const bytes = transparent
      ? await pipeline.png({ compressionLevel: 7 }).toBuffer()
      : await pipeline.flatten({ background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality: JPEG_QUALITY, mozjpeg: false })
        .toBuffer()
    sizes.push({ type: size.type, bytes, side: target, mimeType })
    source = bytes
  }

  const strippedSource = sizes[0]?.bytes ?? square
  const stripped = await generateStrippedThumbnail(new File([toArrayBufferBackedBytes(strippedSource)], "avatar"))
    .then((thumbnail) => thumbnail.bytes)
    .catch((error) => {
      log.warn("Failed to generate profile photo stripped thumbnail", { error })
      return null
    })

  return { sizes, stripped, format: transparent ? "png" : "jpeg", transparent }
}

/** What every user object carries from the photo graph, copied onto the users row. */
export type BuiltProfilePhoto = {
  photoId: number
  stripped: Buffer | null
  transparent: boolean
}

/** Reads the original's bytes from storage. */
export async function readOriginalPhotoBytes(file: DbFile): Promise<Uint8Array> {
  const size = file.fileSize
  if (size === null || !Number.isSafeInteger(size) || size <= 0 || size > PROFILE_PHOTO_MAX_ORIGINAL_BYTES) {
    throw new Error("Profile photo original has an unusable size")
  }
  if (!file.pathEncrypted || !file.pathIv || !file.pathTag) throw new Error("Profile photo original has no path")
  const r2 = getR2()
  if (!r2) throw new Error("Storage is not configured")
  const path = decrypt({ encrypted: file.pathEncrypted, iv: file.pathIv, authTag: file.pathTag })
  return readFileBytes(r2.file(`${FILES_PATH_PREFIX}/${path}`).stream(), size)
}

export type BuildProfilePhotoDeps = {
  readOriginal?: (file: DbFile) => Promise<Uint8Array>
  storeSize?: typeof uploadFileObject
  /** Writes the graph in this transaction instead of its own, so it commits with the caller. */
  tx?: Transaction
}

/**
 * Builds a profile photo graph for an original file: a new photos row whose sizes are the
 * original ("f") plus the square "a", "c" and "d" sizes, with stripped bytes. Size objects are
 * written to storage before the database commit; a failed commit leaves them unreferenced.
 * The owner of the size files is the original's owner.
 */
export async function buildProfilePhoto(
  original: DbFile,
  deps: BuildProfilePhotoDeps = {},
): Promise<BuiltProfilePhoto> {
  if (original.fileType !== "photo") throw new Error("Profile photo original is not a photo")
  const bytes = await (deps.readOriginal ?? readOriginalPhotoBytes)(original)
  const rendered = await renderProfilePhoto(bytes)
  const storeSize = deps.storeSize ?? uploadFileObject
  const extension = rendered.format === "png" ? "png" : "jpg"
  const stored = await Promise.all(rendered.sizes.map(async (size) => {
    const file = new File([toArrayBufferBackedBytes(size.bytes)], `avatar_${size.type}.${extension}`, { type: size.mimeType })
    const prepared = await storeSize(
      file,
      FileTypes.PHOTO,
      { width: size.side, height: size.side, extension, mimeType: size.mimeType, fileName: file.name },
      { userId: original.userId },
      createFileObjectIdentity(FileTypes.PHOTO, extension),
    )
    return { size, prepared }
  }))

  const encryptedStripped = rendered.stripped ? encryptBinary(rendered.stripped) : null
  const writeGraph = async (tx: Transaction): Promise<number> => {
    const [photo] = await tx.insert(photos).values({
      format: rendered.format,
      width: original.width,
      height: original.height,
      transparent: rendered.transparent,
      stripped: encryptedStripped?.encrypted ?? null,
      strippedIv: encryptedStripped?.iv ?? null,
      strippedTag: encryptedStripped?.authTag ?? null,
      date: new Date(),
    }).returning({ id: photos.id })
    if (!photo) throw new Error("No photo returned from database")

    const sizeRows: (typeof photoSizes.$inferInsert)[] = [{
      fileId: original.id,
      photoId: photo.id,
      size: "f",
      width: original.width,
      height: original.height,
    }]
    for (const { size, prepared } of stored) {
      const [file] = await tx.insert(files).values(prepared.dbFile).returning({ id: files.id })
      if (!file) throw new Error("No file returned from database")
      if (prepared.partHashes) await tx.insert(filePartHashes).values({ fileId: file.id, hashes: prepared.partHashes })
      sizeRows.push({ fileId: file.id, photoId: photo.id, size: size.type, width: size.side, height: size.side })
    }
    await tx.insert(photoSizes).values(sizeRows)
    return photo.id
  }
  const photoId = deps.tx ? await writeGraph(deps.tx) : await db.transaction(writeGraph)

  return { photoId, stripped: rendered.stripped, transparent: rendered.transparent }
}

/**
 * The users columns for a current photo. `built` is absent when the graph could not be made:
 * the user then shows the original through the legacy fields only, and the backfill task
 * builds the graph later.
 */
export function profilePhotoColumns(
  original: DbFile | null,
  built: BuiltProfilePhoto | null,
): Pick<DbNewUser, "photoFileId" | "photoId" | "photoStripped" | "photoTransparent"> {
  return {
    photoFileId: original?.id ?? null,
    photoId: original && built ? built.photoId : null,
    photoStripped: original && built ? built.stripped : null,
    photoTransparent: original && built ? built.transparent : null,
  }
}

/** Builds the graph for a new current photo, falling back to legacy-only columns on failure. */
export async function profilePhotoColumnsFor(
  original: DbFile | null,
  deps?: BuildProfilePhotoDeps,
): Promise<ReturnType<typeof profilePhotoColumns>> {
  if (!original) return profilePhotoColumns(null, null)
  const built = await buildProfilePhoto(original, deps).catch((error) => {
    log.error("Failed to build profile photo graph; using the original only", { error, fileId: original.id })
    return null
  })
  return profilePhotoColumns(original, built)
}
