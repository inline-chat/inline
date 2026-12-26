// Pure planning for `bun run check`: which Apple checks a working tree needs,
// keyed by the same input hashes CI uses, so identical inputs are never built twice.
import {
  appleLaneInputs,
  appleSwiftPackages,
  laneFiles,
  localPackageClosure,
} from "../ci/validation-gates.mjs"

export type CheckKind = "lint" | "package" | "app"

export interface Check {
  /** Stable id, e.g. `package:InlineKit`, `app:macos`, `lint:apple`. */
  id: string
  kind: CheckKind
  /** Package name for package checks, platform for app checks. */
  target: string
  /** Digest of every tracked input of this check in the snapshot tree. */
  hash: string
  /** CI lane whose marker also proves this check (same inputs, same or stronger build). */
  ciLane?: string
  heavy: boolean
}

type ReadManifest = (name: string) => string | undefined

/** `entries` are `git ls-tree -r` lines; `hashFiles` digests the subset of lines for the given paths. */
export function planChecks(options: {
  entries: string[]
  changed: string[]
  readManifest: ReadManifest
  hashFiles: (lines: string[]) => string
  only?: string[]
}): Check[] {
  const { entries, changed, readManifest, hashFiles } = options
  const byPath = new Map(entries.map((line) => [line.slice(line.indexOf("\t") + 1), line]))
  const files = [...byPath.keys()].sort()
  const lanes = appleLaneInputs(readManifest)
  const digest = (paths: string[]) => hashFiles(paths.map((file) => byPath.get(file)!).filter(Boolean))
  // Match changed paths against the rules, not the snapshot, so deleted files count too.
  const touches = (rules: Parameters<typeof laneFiles>[0]) => laneFiles(rules, changed).length > 0

  const checks: Check[] = []
  const add = (check: Check, rules: Parameters<typeof laneFiles>[0]) => {
    if (options.only && !options.only.some((pattern) => check.id === pattern || check.id.startsWith(`${pattern}:`) || check.target === pattern)) return
    if (!options.only && !touches(rules)) return
    checks.push(check)
  }

  const lintRules = { include: ["apple/", "scripts/apple/check-source-contracts.sh", "scripts/apple/swiftlint.sh"], exclude: [], ignore: () => false }
  add({ id: "lint:apple", kind: "lint", target: "apple", hash: digest(laneFiles(lintRules, files)), heavy: false }, lintRules)

  // Locally, test only the packages whose dependency closure changed, not a whole CI lane.
  for (const lane of ["swift-main", "swift-utilities"] as const) {
    for (const name of appleSwiftPackages[lane]) {
      // InlineKit's tests replay the realtime core's scripts.
      const scripts = name === "InlineKit" ? ["conformance/"] : []
      const rules = { include: ["scripts/apple/run-ci-checks.sh", ...scripts, ...localPackageClosure([name], readManifest).map((dir) => `apple/${dir}/`)], exclude: [], ignore: (file: string) => file.endsWith(".md") }
      add({ id: `package:${name}`, kind: "package", target: name, hash: digest(laneFiles(rules, files)), heavy: true }, rules)
    }
  }

  for (const [lane, platform] of [["macos-app", "macos"], ["ios-app", "ios"]] as const) {
    add({ id: `app:${platform}`, kind: "app", target: platform, hash: digest(laneFiles(lanes[lane], files)), ciLane: lane, heavy: true }, lanes[lane])
  }
  return checks
}

export interface HostLoad {
  load1: number
  cores: number
  busyBuild: boolean
}

/** A machine can take a heavy check when no other build runs and it is not already loaded. */
export function hostAvailable(load: HostLoad, maxLoadPerCore = 0.5) {
  return !load.busyBuild && load.load1 / Math.max(1, load.cores) <= maxLoadPerCore
}
