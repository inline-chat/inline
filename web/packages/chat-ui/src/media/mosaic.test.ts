import { describe, expect, it } from "vitest"
import { albumMosaic, MOSAIC_MAX_PER_ROW, type Mosaic } from "./mosaic"

// The Mac's `AlbumMosaicTests`: 280 wide, 360 tall at most.
const layout = (ratios: number[]) => albumMosaic(ratios, { width: 280, maxHeight: 360 })

const checkInvariants = (mosaic: Mosaic, count: number) => {
  expect(mosaic.tiles).toHaveLength(count)
  expect(mosaic.rows.reduce((sum, n) => sum + n, 0)).toBe(count)
  expect(mosaic.width).toBe(280)
  expect(mosaic.height).toBeLessThanOrEqual(360.01)
  let index = 0
  let previousBottom = -1
  for (const n of mosaic.rows) {
    const row = mosaic.tiles.slice(index, index + n)
    expect(row[0]!.x).toBe(0)
    expect(row.at(-1)!.x + row.at(-1)!.width).toBe(280)
    expect(new Set(row.map((tile) => tile.y)).size).toBe(1)
    expect(row[0]!.y).toBeGreaterThan(previousBottom)
    for (let i = 1; i < row.length; i++) expect(row[i]!.x).toBeGreaterThan(row[i - 1]!.x + row[i - 1]!.width)
    for (const tile of row) {
      expect(tile.width).toBeGreaterThan(0)
      expect(tile.height).toBeGreaterThan(0)
      // On the device-pixel grid (scale 2).
      expect((tile.x * 2) % 1).toBe(0)
    }
    previousBottom = row[0]!.y + row[0]!.height
    index += n
  }
}

describe("albumMosaic (Mac AlbumMosaic)", () => {
  it("puts two squares side by side and stacks two wide photos", () => {
    const squares = layout([1, 1])
    checkInvariants(squares, 2)
    expect(squares.rows).toEqual([2])
    const wide = layout([16 / 9, 16 / 9])
    checkInvariants(wide, 2)
    expect(wide.rows).toEqual([1, 1])
    expect(layout([0.75, 0.75]).rows).toEqual([2])
  })

  it("fits every count from two to ten, at most four in a row, and names the outer corners", () => {
    const shapes = [1, 1.5, 0.66, 1.78, 0.56, 1, 1.33, 0.75, 2.4, 1]
    for (let count = 2; count <= 10; count++) {
      const mosaic = layout(shapes.slice(0, count))
      checkInvariants(mosaic, count)
      expect(mosaic.rows.every((n) => n <= MOSAIC_MAX_PER_ROW)).toBe(true)
      const corners = new Set(mosaic.tiles.flatMap((tile) => tile.corners))
      expect([...corners].sort()).toEqual(["bottomLeft", "bottomRight", "topLeft", "topRight"])
      expect(mosaic.tiles[0]!.corners).toContain("topLeft")
      expect(mosaic.tiles.at(-1)!.corners).toContain("bottomRight")
    }
  })

  it("treats invalid ratios as square and has nothing for no items", () => {
    checkInvariants(layout([Number.NaN, 0]), 2)
    expect(layout([])).toEqual({ width: 0, height: 0, tiles: [], rows: [] })
  })
})
