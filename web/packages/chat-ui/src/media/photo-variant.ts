/**
 * Which stored size of a photo to request for a box: the smallest one that
 * covers it at the device pixel ratio, else the best (`bestPhotoSize`, the
 * Mac's choice for every box). A row carries no fetch state; the media layer
 * turns the chosen size into a request (`fileUniqueId` through
 * `getFilePart`, or the size's signed `cdnUrl`, which may have expired).
 */

import type { PhotoInfo, PhotoSizeInfo } from "@inline/core-protocol"
import type { Box } from "./layout"
import { bestPhotoSize, hasSource } from "./variants"

export type PhotoVariantRequest = {
  readonly size: PhotoSizeInfo
  /** True when the size is smaller than the box at this pixel ratio (the best there is). */
  readonly undersized: boolean
}

/**
 * The size to request for a box at a device pixel ratio: the smallest size
 * with a source that covers the box in both dimensions, else the best size.
 */
export const photoVariantFor = (
  photo: PhotoInfo | undefined,
  box: Box,
  pixelRatio = 1,
): PhotoVariantRequest | undefined => {
  const ratio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1
  const needWidth = Math.ceil(box.width * ratio)
  const needHeight = Math.ceil(box.height * ratio)
  let cover: PhotoSizeInfo | undefined
  for (const size of photo?.sizes ?? []) {
    if (size.type === "s" || !hasSource(size)) continue
    const covers = size.width >= needWidth && size.height >= needHeight
    if (covers && (!cover || size.width * size.height < cover.width * cover.height)) cover = size
  }
  if (cover) return { size: cover, undersized: false }
  const best = bestPhotoSize(photo)
  return best ? { size: best, undersized: true } : undefined
}
