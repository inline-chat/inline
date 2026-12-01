import { describe, expect, it } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { appleLaneHashes, digestTreeLines } from "../ci/validation-gates.mjs"
import { hostAvailable, planChecks } from "./plan"

const repoRoot = path.resolve(import.meta.dir, "../..")
const readManifest = (name: string) => {
  const file = path.join(repoRoot, "apple", name, "Package.swift")
  return existsSync(file) ? readFileSync(file, "utf8") : undefined
}
const entries = Bun.spawnSync(["git", "ls-tree", "-r", "--full-tree", "HEAD"], { cwd: repoRoot }).stdout.toString().split("\n").filter(Boolean)
const ids = (changed: string[], only?: string[]) => planChecks({ entries, changed, readManifest, hashFiles: digestTreeLines, only }).map((check) => check.id)

describe("bun run check planning", () => {
  it("checks only what a change can affect", () => {
    expect(ids(["apple/InlineMac/App/AppDelegate.swift"])).toEqual(["lint:apple", "app:macos"])
    expect(ids(["apple/InlineMacUI/Sources/InlineMacUI/X.swift"])).toEqual(["lint:apple", "package:InlineMacUI", "app:macos"])
    expect(ids(["apple/InlineTimeline/Sources/InlineTimeline/X.swift"])).toEqual(
      ["lint:apple", "package:InlineIOSUI", "package:InlineMacUI", "package:InlineTimeline", "app:macos", "app:ios"])
    expect(ids(["server/src/index.ts", "cli/src/main.rs"])).toEqual([])
  })

  it("runs exactly the requested checks with --only", () => {
    expect(ids([], ["app:ios", "package:InlineKit"])).toEqual(["package:InlineKit", "app:ios"])
    expect(ids([], ["package"])).toContain("package:InlineMath")
  })

  it("hashes app checks exactly like the CI lane, so CI markers can prove them", () => {
    const checks = planChecks({ entries, changed: [], readManifest, hashFiles: digestTreeLines, only: ["app"] })
    const ci = appleLaneHashes(entries, readManifest)
    expect(checks.find((check) => check.id === "app:macos")?.hash).toBe(ci["macos-app"])
    expect(checks.find((check) => check.id === "app:ios")?.hash).toBe(ci["ios-app"])
  })

  it("treats a machine as available only when idle enough and not building", () => {
    expect(hostAvailable({ load1: 1, cores: 8, busyBuild: false })).toBe(true)
    expect(hostAvailable({ load1: 6, cores: 8, busyBuild: false })).toBe(false)
    expect(hostAvailable({ load1: 0.2, cores: 8, busyBuild: true })).toBe(false)
  })
})
