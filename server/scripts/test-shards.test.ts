import { describe, expect, test } from "bun:test"
import { assignShards, longestFirst, parseShard, weigh } from "./test-shards"

const files = Array.from({ length: 40 }, (_, i) => ({ path: `src/f${String(i).padStart(2, "0")}.test.ts` }))
const timings = Object.fromEntries(files.slice(0, 35).map((file, i) => [file.path, ((i * 7919) % 97 + 1) * 100]))

describe("test shards", () => {
  test("every file lands in exactly one shard and loads stay balanced", () => {
    const weights = weigh(files.map((file) => file.path), timings)
    for (const total of [1, 2, 3, 5]) {
      const shards = assignShards(files, weights, total)
      expect(shards.flat().map((file) => file.path).sort()).toEqual(files.map((file) => file.path))
      const loads = shards.map((shard) => shard.reduce((sum, file) => sum + weights.get(file.path)!, 0))
      expect(Math.max(...loads) - Math.min(...loads)).toBeLessThanOrEqual(Math.max(...weights.values()))
    }
  })

  test("the split does not depend on input order", () => {
    const weights = weigh(files.map((file) => file.path), timings)
    const forward = assignShards(files, weights, 3).map((shard) => shard.map((file) => file.path))
    const reversed = assignShards([...files].reverse(), weights, 3).map((shard) => shard.map((file) => file.path))
    expect(reversed).toEqual(forward)
  })

  test("unknown files weigh the median and order is longest first", () => {
    const weights = weigh(["a", "b", "c", "new"], { a: 100, b: 300, c: 200 })
    expect(weights.get("new")).toBe(200)
    expect(longestFirst([{ path: "a" }, { path: "b" }, { path: "c" }, { path: "new" }], weights).map((file) => file.path)).toEqual(["b", "c", "new", "a"])
  })

  test("rejects malformed shard specs", () => {
    expect(parseShard("2/3")).toEqual({ index: 2, total: 3 })
    for (const bad of ["0/3", "4/3", "3", "1/0", "a/b", "1/3 "]) expect(() => parseShard(bad)).toThrow()
  })
})
