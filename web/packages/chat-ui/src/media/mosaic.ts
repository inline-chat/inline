/**
 * Tile geometry for an album: photos and videos sent together (one
 * `groupedId`), drawn as one grid in one bubble. A port of the Mac's
 * `AlbumMosaic` (Telegram's arrangement): tiles keep their order and read in
 * rows; every row spans the full width, so the grid is a rectangle whose
 * outer corners the bubble rounds; tiles draw aspect-fill, so a row whose
 * natural height is clamped crops a little instead of leaving gaps.
 *
 * Every split of the items into rows of 1 to 4 (at most 512 for ten) is
 * scored and the best kept: rows near half the width tall (two squares side
 * by side), little cropping, the grid near its ideal height and under the cap.
 *
 * Pure. Sizes are CSS pixels, rounded to device pixels by `scale`.
 */

import type { MessageRow } from "@inline/core-protocol"
import { mediaFrame } from "./frame"
import { mediaMetrics } from "./layout"

export type MosaicCorner = "topLeft" | "topRight" | "bottomLeft" | "bottomRight"

export type MosaicTile = {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  /** Grid corners this tile touches. */
  readonly corners: readonly MosaicCorner[]
}

export type Mosaic = {
  readonly width: number
  readonly height: number
  /** One per input item, in input order. */
  readonly tiles: readonly MosaicTile[]
  /** Item counts per row, top to bottom. */
  readonly rows: readonly number[]
}

export type MosaicMetrics = {
  /** The grid's width. */
  readonly width: number
  /** The tallest the grid may be. Default: Telegram's 300 × 380 box scaled to the width. */
  readonly maxHeight?: number
  /** Gap between tiles. Default 2. */
  readonly spacing?: number
  /** No row is shorter. Default 64. */
  readonly minRowHeight?: number
  /** No row is taller. Default three quarters of the width. */
  readonly maxRowHeight?: number
  /** Device pixel ratio for rounding. Default 2. */
  readonly scale?: number
}

/** Most items in one row. */
export const MOSAIC_MAX_PER_ROW = 4

type Resolved = Required<Omit<MosaicMetrics, "scale">>

/** Row sizes, each 1 to 4, summing to `count`, in order. */
export const mosaicSplits = (count: number): number[][] => {
  const result: number[][] = []
  const extend = (prefix: number[], remaining: number) => {
    if (remaining === 0) {
      result.push(prefix)
      return
    }
    for (let size = 1; size <= Math.min(MOSAIC_MAX_PER_ROW, remaining); size++) extend([...prefix, size], remaining - size)
  }
  extend([], count)
  return result
}

const naturalHeight = (ratios: readonly number[], m: Resolved) =>
  (m.width - m.spacing * (ratios.length - 1)) / ratios.reduce((sum, ratio) => sum + ratio, 0)

const clamped = (natural: number, m: Resolved) => Math.min(Math.max(natural, m.minRowHeight), m.maxRowHeight)

const score = (rows: readonly number[], ratios: readonly number[], m: Resolved): number => {
  const comfortable = m.width / 2
  let total = m.spacing * (rows.length - 1)
  let value = 0
  let start = 0
  for (const count of rows) {
    const natural = naturalHeight(ratios.slice(start, start + count), m)
    const height = clamped(natural, m)
    total += height
    value += ((height - comfortable) / comfortable) ** 2
    value += 2 * ((natural - height) / height) ** 2
    start += count
  }
  const ideal = Math.min(m.maxHeight, m.width * 0.9)
  value += ((total - ideal) / ideal) ** 2
  if (total > m.maxHeight) value += 10 * ((total - m.maxHeight) / m.maxHeight) ** 2 + 1
  return value
}

/** Lay out items with these aspect ratios (width / height; invalid ones count as square). */
export const albumMosaic = (aspectRatios: readonly number[], metrics: MosaicMetrics): Mosaic => {
  const ratios = aspectRatios.map((ratio) => (Number.isFinite(ratio) && ratio > 0 ? Math.min(Math.max(ratio, 0.25), 4) : 1))
  if (ratios.length === 0 || metrics.width <= 0) return { width: 0, height: 0, tiles: [], rows: [] }
  const m: Resolved = {
    width: metrics.width,
    maxHeight: metrics.maxHeight ?? (metrics.width * 380) / 300,
    spacing: metrics.spacing ?? 2,
    minRowHeight: metrics.minRowHeight ?? 64,
    maxRowHeight: metrics.maxRowHeight ?? metrics.width * 0.75,
  }
  let best: { score: number; rows: number[] } | undefined
  for (const split of mosaicSplits(ratios.length)) {
    const value = score(split, ratios, m)
    if (!best || value < best.score) best = { score: value, rows: split }
  }
  return place(best?.rows ?? [ratios.length], ratios, m, metrics.scale ?? 2)
}

const place = (rows: readonly number[], ratios: readonly number[], m: Resolved, scale: number): Mosaic => {
  const round = (value: number) => Math.round(value * scale) / scale
  let heights: number[] = []
  let start = 0
  for (const count of rows) {
    heights.push(clamped(naturalHeight(ratios.slice(start, start + count), m), m))
    start += count
  }
  // Over the cap even so: shrink every row alike (they crop).
  const spacingTotal = m.spacing * (rows.length - 1)
  const natural = heights.reduce((sum, height) => sum + height, 0)
  if (natural + spacingTotal > m.maxHeight && natural > 0) {
    const factor = Math.max(m.maxHeight - spacingTotal, 0) / natural
    heights = heights.map((height) => height * factor)
  }
  const width = round(m.width)
  const tiles: MosaicTile[] = []
  let y = 0
  start = 0
  rows.forEach((count, rowIndex) => {
    const top = round(y)
    const bottom = round(y + heights[rowIndex]!)
    const rowRatios = ratios.slice(start, start + count)
    const available = width - m.spacing * (count - 1)
    const sum = rowRatios.reduce((total, ratio) => total + ratio, 0)
    let x = 0
    rowRatios.forEach((ratio, offset) => {
      const last = offset === count - 1
      const left = round(x)
      // The last tile ends exactly at the edge, whatever rounding did before it.
      const right = last ? width : round(x + (available * ratio) / sum)
      const corners: MosaicCorner[] = []
      if (rowIndex === 0 && offset === 0) corners.push("topLeft")
      if (rowIndex === 0 && last) corners.push("topRight")
      if (rowIndex === rows.length - 1 && offset === 0) corners.push("bottomLeft")
      if (rowIndex === rows.length - 1 && last) corners.push("bottomRight")
      tiles.push({ x: left, y: top, width: right - left, height: bottom - top, corners })
      x += (available * ratio) / sum + m.spacing
    })
    y += heights[rowIndex]! + m.spacing
    start += count
  })
  const height = tiles.reduce((max, tile) => Math.max(max, tile.y + tile.height), 0)
  return { width, height, tiles, rows }
}

/** Width over height of a row's photo or video; square when unknown. */
const ratioOf = (row: Pick<MessageRow, "media" | "text">): number => {
  const media = mediaFrame(row)
  return media && "box" in media && media.box.width > 0 && media.box.height > 0 ? media.box.width / media.box.height : 1
}

/** Whether an album row is in its grid (a photo or video); files are rows under it. */
export const isAlbumMedia = (row: Pick<MessageRow, "media">): boolean => row.media?.kind === "photo" || row.media?.kind === "video"

// ---------------------------------------------------------------------------
// The minimal message style

/** Between an album's pictures where each stands alone (Mac `AlbumMosaic.islands`). */
export const ISLAND_SPACING = 6
/** How tall they are: the most, and the least before there are more lines of them. */
const ISLAND_HEIGHT = { most: 120, least: 72, step: 8 } as const
/** Their widths, for a height of 1. */
export const ISLAND_WIDTHS = { least: 0.6, most: 1.8 } as const

const islandRatio = (ratio: number): number => (Number.isFinite(ratio) && ratio > 0 ? Math.min(Math.max(ratio, 0.25), 4) : 1)

/** How many lines pictures this tall take, each put beside the one before it where it fits, like words. */
export const islandLines = (ratios: readonly number[], height: number, width: number): number => {
  let lines = 0
  let used = Number.POSITIVE_INFINITY
  for (const ratio of ratios) {
    const own = Math.min(height * Math.min(Math.max(islandRatio(ratio), ISLAND_WIDTHS.least), ISLAND_WIDTHS.most), width)
    if (used + ISLAND_SPACING + own <= width) used += ISLAND_SPACING + own
    else {
      lines += 1
      used = own
    }
  }
  return lines
}

/** The height of an album's pictures in a line this wide: smaller while they take more than two lines, then as many lines as `maxHeight` holds. */
export const islandHeight = (ratios: readonly number[], width: number, maxHeight = (width * 380) / 300): number => {
  let height: number = ISLAND_HEIGHT.most
  while (height > ISLAND_HEIGHT.least && islandLines(ratios, height, width) > 2) height = Math.max(ISLAND_HEIGHT.least, height - ISLAND_HEIGHT.step)
  const lines = islandLines(ratios, height, width)
  const spacing = (lines - 1) * ISLAND_SPACING
  return lines > 1 && lines * height + spacing > maxHeight ? Math.max(24, (maxHeight - spacing) / lines) : height
}

/** The text's width in the narrowest panes, a phone's among them. */
const NARROW_WIDTH = 300

export type AlbumIslands = {
  /** Width over height of each photo and video, in order. */
  readonly ratios: readonly number[]
  /** Their height where the text is as wide as it gets, and in a narrow pane. The view picks by its own width. */
  readonly wide: number
  readonly narrow: number
}

/** An album's photos and videos in the minimal message style, for a text `textWidth` wide at most. */
export const albumIslands = (rows: readonly Pick<MessageRow, "media" | "text">[], textWidth: number): AlbumIslands => {
  const ratios = rows.filter(isAlbumMedia).map((row) => islandRatio(ratioOf(row)))
  return { ratios, wide: islandHeight(ratios, textWidth), narrow: islandHeight(ratios, NARROW_WIDTH) }
}

/** An album's grid at the bubble's media width (`mediaMetrics.maxSide`), for its photos and videos in order. */
export const albumGridMosaic = (rows: readonly Pick<MessageRow, "media" | "text">[]): Mosaic =>
  albumMosaic(rows.filter(isAlbumMedia).map(ratioOf), { width: mediaMetrics.maxSide })
