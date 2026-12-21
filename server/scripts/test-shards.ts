import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

// Recorded per-file durations (ms) from a CI run on main, refreshed with
// scripts/update-test-timings.ts. Shards only need relative weights, so a stale
// record still balances; a file it does not know weighs the median.
export const timingsPath = resolve(import.meta.dir, "test-timings.json")

export type Shard = { index: number; total: number }
export type Timings = Record<string, number>

export const parseShard = (value: string): Shard => {
  const match = /^([1-9][0-9]?)\/([1-9][0-9]?)$/.exec(value)
  const index = Number(match?.[1])
  const total = Number(match?.[2])
  if (!match || index > total) throw new Error("--shard must be INDEX/TOTAL, e.g. 2/3, with 1 <= INDEX <= TOTAL <= 99.")
  return { index, total }
}

export const loadTimings = (path = timingsPath): Timings => {
  if (!existsSync(path)) return {}
  const record = JSON.parse(readFileSync(path, "utf8")) as { version?: number; files?: Timings }
  if (record.version !== 1 || typeof record.files !== "object" || record.files === null) {
    throw new Error(`Unrecognized test timing record: ${path}`)
  }
  return record.files
}

export const weigh = (paths: readonly string[], timings: Timings): Map<string, number> => {
  const known = paths.map((path) => timings[path]).filter((ms): ms is number => typeof ms === "number" && ms >= 0).sort((a, b) => a - b)
  const fallback = known.length ? known[Math.floor(known.length / 2)]! : 1_000
  return new Map(paths.map((path) => [path, timings[path] ?? fallback]))
}

/** Longest first, path as the tie-break, so every machine computes the same order. */
export const longestFirst = <T extends { path: string }>(files: readonly T[], weights: Map<string, number>): T[] =>
  [...files].sort((a, b) => weights.get(b.path)! - weights.get(a.path)! || a.path.localeCompare(b.path))

/**
 * Deals files longest first to the lightest shard (lowest index on ties). A pure
 * function of the file list and weights: every shard of a run, given the same
 * inputs, agrees on the split, and each file lands in exactly one shard.
 */
export const assignShards = <T extends { path: string }>(files: readonly T[], weights: Map<string, number>, total: number): T[][] => {
  const shards = Array.from({ length: total }, () => ({ load: 0, files: [] as T[] }))
  for (const file of longestFirst(files, weights)) {
    const lightest = shards.reduce((best, shard) => (shard.load < best.load ? shard : best))
    lightest.files.push(file)
    lightest.load += weights.get(file.path)!
  }
  return shards.map((shard) => shard.files)
}
