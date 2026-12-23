/**
 * The best stored size of a photo.
 *
 * `bestPhotoSize` is the Mac's choice (`InlineKit/Models/Media.swift`
 * `bestPhotoSize`): sizes with a source first, then the size class
 * `f > d > c > b > other`, then area, then bytes. The Mac always loads that
 * size and downsamples it.
 *
 * The web asks for less where it can (`photo-variant.ts`).
 */

import type { PhotoInfo, PhotoSizeInfo } from "@inline/core-protocol"

const typeRank = (type: string): number => {
  switch (type) {
    case "f":
      return 4
    case "d":
      return 3
    case "c":
      return 2
    case "b":
      return 1
    default:
      return 0
  }
}

/** Whether there is somewhere to get it from. */
export const hasSource = (size: PhotoSizeInfo): boolean => size.cdnUrl !== undefined || size.fileUniqueId !== undefined

const compareBest = (a: PhotoSizeInfo, b: PhotoSizeInfo): number =>
  Number(hasSource(a)) - Number(hasSource(b)) ||
  typeRank(a.type) - typeRank(b.type) ||
  a.width * a.height - b.width * b.height ||
  (a.size ?? 0) - (b.size ?? 0)

/** The Mac's best size. Undefined when the photo has no stored size. */
export const bestPhotoSize = (photo: PhotoInfo | undefined): PhotoSizeInfo | undefined => {
  let best: PhotoSizeInfo | undefined
  for (const size of photo?.sizes ?? []) {
    if (size.type === "s") continue
    if (!best || compareBest(size, best) > 0) best = size
  }
  return best
}
