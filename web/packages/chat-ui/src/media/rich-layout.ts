/**
 * Boxes for the images inside a rich message: one image, and an album strip.
 * Apart from `layout.ts` because only the content chunk draws them.
 */

import type { MessageRow } from "@inline/core-protocol"
import { finitePositive, mediaDimensions, mediaMetrics, type Box } from "./layout"

/** A rich image block's box: at most `min(available, 420)` x 420, never upscaled. */
export const richImageBox = (dimensions: Box | undefined, availableWidth?: number): Box => {
  const maxWidth = Math.min(finitePositive(availableWidth) || mediaMetrics.richImageMaxSide, mediaMetrics.richImageMaxSide)
  const maxHeight = mediaMetrics.richImageMaxSide
  const source =
    dimensions && dimensions.width > 0 && dimensions.height > 0 ? dimensions : mediaMetrics.richImageUnknown
  const scale = Math.min(1, maxWidth / source.width, maxHeight / source.height)
  return { width: Math.max(1, Math.floor(source.width * scale)), height: Math.max(1, Math.floor(source.height * scale)) }
}

export type AlbumItemBox = Box & { readonly x: number }

export type AlbumLayout = {
  readonly items: readonly AlbumItemBox[]
  /** Total width of the strip; it scrolls horizontally when wider than the column. */
  readonly width: number
  readonly height: number
}

/** The album strip: one row, fixed height. Undefined for 0 or more than 10 items (fall back). */
export const albumLayout = (dimensions: readonly (Box | undefined)[]): AlbumLayout | undefined => {
  if (dimensions.length === 0 || dimensions.length > mediaMetrics.albumMaxItems) return undefined
  const height = mediaMetrics.albumHeight
  const items: AlbumItemBox[] = []
  let x = 0
  for (const dimension of dimensions) {
    const ratio =
      dimension && dimension.width > 0 && dimension.height > 0
        ? Math.min(mediaMetrics.albumMaxRatio, Math.max(mediaMetrics.albumMinRatio, dimension.width / dimension.height))
        : mediaMetrics.albumDefaultRatio
    const width = Math.min(mediaMetrics.albumMaxItemWidth, Math.max(mediaMetrics.albumMinItemWidth, height * ratio))
    if (items.length > 0) x += mediaMetrics.albumSpacing
    items.push({ x, width, height })
    x += width
  }
  return { items, width: x, height }
}

/**
 * The strip for grouped media messages (consecutive rows with one
 * `groupedId`), by the album rules. The Mac app has no grouped-message
 * mosaic; the web reuses its rich album strip. Undefined for fewer than 2 or
 * more than 10 visual items: render the rows on their own.
 */
export const groupedMediaLayout = (rows: readonly Pick<MessageRow, "media">[]): AlbumLayout | undefined => {
  if (rows.length < 2) return undefined
  if (!rows.every((row) => row.media?.kind === "photo" || row.media?.kind === "video")) return undefined
  return albumLayout(rows.map((row) => mediaDimensions(row.media)))
}
