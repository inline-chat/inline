import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"
import { existsSync } from "node:fs"
import {
  pullRequestFiles,
  serverInputsChanged,
  appleBuildMode,
  appleLaneHashes,
  appleLaneJobNames,
  applePackageDirs,
  appleSwiftPackages,
  checkResults,
  findAppleMarkers,
  integrationRules,
  localPackageClosure,
  mergeCommitFiles,
  selectAppleLanes,
  selectIntegrationJobs,
  validationJobs,
} from "./validation-gates.mjs"

const repoRoot = path.resolve(import.meta.dir, "../..")
const readManifest = (name: string) => {
  const file = path.join(repoRoot, "apple", name, "Package.swift")
  return existsSync(file) ? readFileSync(file, "utf8") : undefined
}
const tree = (Bun.spawnSync(["git", "ls-tree", "-r", "--full-tree", "HEAD"], { cwd: repoRoot }).stdout.toString()).split("\n").filter(Boolean)

/** Lanes whose input hash changes when `file` changes (or appears). */
function lanesTouchedBy(file: string) {
  const before = appleLaneHashes(tree, readManifest)
  const edited = tree.filter((line) => !line.endsWith(`\t${file}`))
  edited.push(`100644 blob ${"f".repeat(40)}\t${file}`)
  const after = appleLaneHashes(edited, readManifest)
  return validationJobs.apple.filter((lane) => before[lane] !== after[lane])
}

describe("Apple lane inputs", () => {
  it("tests exactly the packages each Swift lane hashes", () => {
    const workflow = readFileSync(path.join(repoRoot, ".github/workflows/apple-validation.yml"), "utf8")
    const runs = [...workflow.matchAll(/run: bash scripts\/apple\/run-ci-checks\.sh ([A-Za-z ]+)$/gm)].map((match) => match[1].trim().split(/\s+/))
    for (const packages of Object.values(appleSwiftPackages)) {
      expect(runs.some((run) => JSON.stringify([...run].sort()) === JSON.stringify([...packages].sort())), packages.join(" ")).toBe(true)
    }
  })

  it("follows local package dependencies transitively", () => {
    expect(localPackageClosure(["InlineMacUI"], readManifest)).toEqual(
      ["InlineContextMenu", "InlineKit", "InlineMacSidebarModel", "InlineMacUI", "InlineMath", "InlineSpeech", "InlineThumbnailing", "InlineTimeline", "InlineTranslation", "InlineUI"])
    expect(() => localPackageClosure(["NoSuchPackage"], readManifest)).toThrow()
  })

  it("runs every Apple package that has tests in a package lane", () => {
    const tested = new Set([...appleSwiftPackages["swift-main"], ...appleSwiftPackages["swift-utilities"]])
    const untested = applePackageDirs(path.join(repoRoot, "apple")).filter((name) => /\.testTarget\(/.test(readManifest(name) ?? "") && !tested.has(name))
    expect(untested).toEqual([])
  })

  it("selects only the lanes a change can affect", () => {
    expect(lanesTouchedBy("apple/InlineMac/App/AppDelegate.swift")).toEqual(["contracts", "macos-app"])
    expect(lanesTouchedBy("apple/InlineIOS/Shared/Bridge.swift")).toEqual(["contracts", "ios-app"])
    expect(lanesTouchedBy("apple/InlineShareExtension/ShareView.swift")).toEqual(["contracts", "ios-app"])
    expect(lanesTouchedBy("apple/InlineKit/Sources/InlineKit/Example.swift")).toEqual(["contracts", "swift-main", "macos-app", "ios-app"])
    expect(lanesTouchedBy("apple/InlineThumbnailing/Sources/Example.swift")).toEqual(["contracts", "swift-main", "swift-utilities", "macos-app", "ios-app"])
    expect(lanesTouchedBy("apple/InlineTimeline/Sources/Example.swift")).toEqual(["contracts", "swift-main", "swift-utilities", "macos-app", "ios-app"])
    expect(lanesTouchedBy("apple/InlineWebWidget/Sources/Example.swift")).toEqual(["contracts", "swift-utilities", "macos-app"])
    expect(lanesTouchedBy("conformance/realtime/lanes.json")).toEqual(["swift-main"])
    expect(lanesTouchedBy("apple/TimelineLab/Sources/Example.swift")).toEqual(["contracts"])
    expect(lanesTouchedBy("apple/InlineKit/README.md")).toEqual(["contracts"])
    expect(lanesTouchedBy("scripts/macos/fetch-sparkle.sh")).toEqual(["contracts", "macos-app"])
    expect(lanesTouchedBy("cli/tests/fixtures/signed-channel.json")).toEqual(["swift-main"])
    expect(lanesTouchedBy("packages/protocol/trust-roots/inline-protocol-production.json")).toEqual(["swift-main", "macos-app", "ios-app"])
    expect(lanesTouchedBy("proto/core.proto")).toEqual(["contracts"])
    expect(lanesTouchedBy("scripts/macos/release-app.ts")).toEqual(["contracts"])
    for (const unrelated of ["server/src/index.ts", "cli/src/main.rs", "plugins/hermes-agent/package.json", "README.md", "crates/sdk/src/lib.rs"]) {
      expect(lanesTouchedBy(unrelated), unrelated).toEqual([])
    }
  })

  it("fails open: shared and unknown Apple inputs reach every lane that could use them", () => {
    expect(lanesTouchedBy("apple/Inline.xcodeproj/project.pbxproj")).toEqual(["contracts", "macos-app", "ios-app"])
    expect(lanesTouchedBy("apple/NewModule/Sources/Thing.swift")).toEqual(["contracts", "macos-app", "ios-app"])
    for (const file of [".github/workflows/apple-validation.yml", "scripts/ci/validation-gates.mjs", "scripts/apple/build-ci-app.sh"]) {
      expect(lanesTouchedBy(file), file).toEqual(validationJobs.apple)
    }
  })
})

describe("Apple selection", () => {
  const full = (lane: string) => `apple-lane-${lane}-abc-full`
  const debug = (lane: string) => `apple-lane-${lane}-abc-debug`
  it("runs every lane without markers, and always on manual runs", () => {
    for (const event of ["push", "pull_request", "workflow_dispatch"]) expect(selectAppleLanes(event, {})).toEqual(validationJobs.apple)
    const allFull = Object.fromEntries(validationJobs.apple.map((lane) => [lane, full(lane)]))
    expect(selectAppleLanes("workflow_dispatch", allFull)).toEqual(validationJobs.apple)
  })
  it("skips lanes whose inputs already passed", () => {
    const allFull = Object.fromEntries(validationJobs.apple.map((lane) => [lane, full(lane)]))
    expect(selectAppleLanes("push", allFull)).toEqual([])
    expect(selectAppleLanes("pull_request", allFull)).toEqual([])
    expect(selectAppleLanes("pull_request", { "macos-app": debug("macos-app") })).toEqual(["contracts", "swift-main", "swift-utilities", "ios-app"])
  })
  it("skips agent pull requests unless they carry the apple-ci label", () => {
    expect(selectAppleLanes("pull_request", {}, { headRef: "claude/fix-scroll", labels: [] })).toEqual([])
    expect(selectAppleLanes("pull_request", {}, { headRef: "codex/fix-scroll", labels: ["bug"] })).toEqual([])
    expect(selectAppleLanes("pull_request", {}, { headRef: "claude/fix-scroll", labels: ["apple-ci"] })).toEqual(validationJobs.apple)
    expect(selectAppleLanes("pull_request", {}, { headRef: "mo/fix-scroll", labels: [] })).toEqual(validationJobs.apple)
    expect(selectAppleLanes("push", {}, { headRef: "claude/fix-scroll" })).toEqual(validationJobs.apple)
  })
  it("requires a Release-qualified marker for app lanes on main", () => {
    expect(selectAppleLanes("push", { ...Object.fromEntries(validationJobs.apple.map((lane) => [lane, full(lane)])), "macos-app": debug("macos-app") })).toEqual(["macos-app"])
    expect(appleBuildMode("pull_request", "macos-app")).toBe("debug")
    expect(appleBuildMode("push", "macos-app")).toBe("full")
    expect(appleBuildMode("pull_request", "swift-main")).toBe("full")
  })
})

describe("Apple markers", () => {
  const us = 100
  const fork = 200
  const hashes = Object.fromEntries(validationJobs.apple.map((lane) => [lane, "abc"]))
  type Json = Record<string, any>
  /** GitHub holding the markers one run left, saved the way the workflow names them. */
  function github({ event = "pull_request", run = {}, artifact = {}, conclusion = "success", lanes = validationJobs.apple, mode }: { event?: string; run?: Json; artifact?: Json; conclusion?: string | null; lanes?: string[]; mode?: string } = {}) {
    const names = lanes.map((lane) => `apple-lane-${lane}-abc-${mode ?? appleBuildMode(event, lane)}`)
    return async (request: string): Promise<Json> => {
      const url = new URL(request, "https://api.github.com/")
      if (url.pathname.endsWith("/artifacts")) {
        const name = url.searchParams.get("name")
        return { artifacts: names.filter((saved) => saved === name).map((saved) => ({ name: saved, expired: false, workflow_run: { id: 7, repository_id: us, head_repository_id: us }, ...artifact })) }
      }
      if (url.pathname.endsWith("/runs/7")) return { id: 7, event, path: ".github/workflows/apple-validation.yml", repository: { id: us }, head_repository: { id: us }, ...run }
      if (url.pathname.endsWith("/runs/7/jobs")) return { jobs: validationJobs.apple.map((lane) => ({ name: appleLaneJobNames[lane as keyof typeof appleLaneJobNames], conclusion })) }
      throw new Error(`unexpected request ${request}`)
    }
  }
  /** Lanes that run for `eventName` when GitHub answers with `api`. */
  async function lanesRun(eventName: string, api: (request: string) => Promise<Json>, digests = hashes) {
    return selectAppleLanes(eventName, await findAppleMarkers({ eventName, hashes: digests, api, repository: "o/r", repositoryId: String(us) }))
  }
  const every = validationJobs.apple

  it("names lane jobs as the workflow does", () => {
    const jobs = parse(readFileSync(path.join(repoRoot, ".github/workflows/apple-validation.yml"), "utf8")).jobs
    expect(Object.fromEntries(every.map((lane) => [lane, jobs[lane].name]))).toEqual(appleLaneJobNames)
  })
  it("main reuses a pull request's lanes except the Debug-only apps", async () => {
    expect(await lanesRun("push", github())).toEqual(["macos-app", "ios-app"])
    expect(await lanesRun("pull_request", github())).toEqual([])
  })
  it("main and pull requests reuse every lane of a full run", async () => {
    for (const event of ["push", "workflow_dispatch"]) {
      expect(await lanesRun("push", github({ event }))).toEqual([])
      expect(await lanesRun("pull_request", github({ event }))).toEqual([])
    }
  })
  it("never accepts a full app marker from a pull request, which builds Debug only", async () => {
    expect(await lanesRun("push", github({ mode: "full" }))).toEqual(["macos-app", "ios-app"])
  })
  it("runs a lane whose inputs differ or that left no marker", async () => {
    expect(await lanesRun("push", github({ event: "push" }), { ...hashes, "swift-main": "def" })).toEqual(["swift-main"])
    expect(await lanesRun("push", github({ event: "push", lanes: ["contracts"] }))).toEqual(every.filter((lane) => lane !== "contracts"))
  })
  it("ignores markers from forks, whichever record shows the fork", async () => {
    expect(await lanesRun("push", github({ artifact: { workflow_run: { id: 7, repository_id: us, head_repository_id: fork } } }))).toEqual(every)
    expect(await lanesRun("push", github({ run: { head_repository: { id: fork } } }))).toEqual(every)
    // GitHub reports no head repository once a fork is deleted.
    expect(await lanesRun("push", github({ run: { head_repository: null } }))).toEqual(every)
  })
  it("ignores markers from other workflows, other events, expired artifacts and lanes that did not pass", async () => {
    expect(await lanesRun("push", github({ event: "push", run: { path: ".github/workflows/integrations.yml" } }))).toEqual(every)
    expect(await lanesRun("push", github({ event: "pull_request_target" }))).toEqual(every)
    expect(await lanesRun("push", github({ event: "push", artifact: { expired: true } }))).toEqual(every)
    for (const conclusion of ["failure", "cancelled", "skipped", null]) expect(await lanesRun("push", github({ event: "push", conclusion }))).toEqual(every)
  })
  it("runs only the lanes whose lookup fails or answers something unexpected", async () => {
    const good = github({ event: "push" })
    expect(await lanesRun("push", async () => { throw new Error("HTTP 500") })).toEqual(every)
    expect(await lanesRun("push", async () => ({}))).toEqual(every)
    expect(await lanesRun("push", async (request) => request.includes("/jobs") ? {} : good(request))).toEqual(every)
    expect(await lanesRun("push", async (request) => {
      if (request.includes("apple-lane-ios-app-")) throw new Error("timeout")
      return good(request)
    })).toEqual(["ios-app"])
  })
})

describe("required validation results", () => {
  for (const [kind, jobs] of Object.entries(validationJobs)) {
    const needs = Object.fromEntries(["changes", ...jobs].map((job) => [job, { result: "success" }]))
    it(`${kind}: matches the entire workflow dependency inventory`, () => {
      const filename = { apple: "apple-validation", integrations: "integrations", server: "server-test" }[kind]
      const workflow = parse(readFileSync(path.resolve(import.meta.dir, `../../.github/workflows/${filename}.yml`), "utf8"))
      // Publication is optional on ordinary server CI; its caller waits for it
      // separately. Keep the required gate's inventory limited to validation.
      const optional = kind === "server" ? ["publish"] : []
      expect(Object.keys(workflow.jobs).filter((job) => job !== "required").sort()).toEqual([...Object.keys(needs), ...optional].sort())
      expect([...workflow.jobs.required.needs].sort()).toEqual(Object.keys(needs).sort())
      expect(workflow.jobs.required.if).toBe("${{ always() }}")
      expect(() => checkResults(kind, needs)).not.toThrow()
    })
    it(`${kind}: rejects a failed, cancelled, skipped or missing selected job`, () => {
      for (const job of Object.keys(needs)) {
        for (const result of ["failure", "cancelled", "skipped", undefined]) {
          expect(() => checkResults(kind, { ...needs, [job]: { result } })).toThrow()
        }
      }
      expect(() => checkResults(kind, { ...needs, unknown: { result: "success" } })).toThrow()
    })
  }
  it("accepts Apple skips only with a successful selector and an explicit valid plan", () => {
    const skipped = Object.fromEntries(validationJobs.apple.map((job) => [job, { result: "skipped" }]))
    const needs = { changes: { result: "success" }, ...skipped }
    expect(() => checkResults("apple", needs, [])).not.toThrow()
    expect(() => checkResults("apple", needs, ["contracts"])).toThrow()
    expect(() => checkResults("apple", needs, ["unknown"])).toThrow()
    expect(() => checkResults("apple", { ...needs, changes: { result: "failure" } }, [])).toThrow()
    expect(() => checkResults("apple", { ...needs, contracts: { result: "cancelled" } }, [])).toThrow()
  })
})

describe("server selection", () => {
  it("skips only pull requests whose every path is outside the server inputs", () => {
    for (const files of [["apple/InlineKit/Sources/InlineKit/Database.swift"], ["cli/src/main.rs", "crates/sdk/src/lib.rs", "Cargo.lock"],
      ["web/src/app.tsx", "landing/docs/a.mdx", "plugins/hermes-agent/src/x.ts", "skills/inline/SKILL.md"], ["README.md"], [".github/workflows/apple-validation.yml"]]) {
      expect(serverInputsChanged(files), files.join(",")).toBe(false)
    }
    for (const files of [["server/src/index.ts"], ["packages/sdk/src/index.ts"], ["proto/core.proto"], ["bun.lock"], ["package.json"],
      ["web/package.json"], ["cli/package.json"], ["scripts/ci/audit-server-tests.ts"], ["server/README.md"], [".github/workflows/server-test.yml"],
      ["scripts/ci/validation-gates.mjs"], ["apple/InlineKit/x.swift", "server/src/a.ts"], ["tsconfig.json"]]) {
      expect(serverInputsChanged(files), files.join(",")).toBe(true)
    }
  })

  it("reads old and new paths and refuses a truncated changed-file list", async () => {
    const respond = (files: unknown, status = 200) => (async () => new Response(JSON.stringify({ files }), { status })) as unknown as typeof fetch
    expect(await pullRequestFiles("o/r", "a", "b", "t", respond([{ filename: "web/x.ts", previous_filename: "server/x.ts" }]))).toEqual(["web/x.ts", "server/x.ts"])
    await expect(pullRequestFiles("o/r", "a", "b", "t", respond(Array.from({ length: 300 }, (_, i) => ({ filename: `web/${i}.ts` }))))).rejects.toThrow()
    await expect(pullRequestFiles("o/r", "a", "b", "t", respond(undefined))).rejects.toThrow()
    await expect(pullRequestFiles("o/r", "a", "b", "t", respond([], 404))).rejects.toThrow()
  })

  it("accepts server skips only when the selector chose to skip", () => {
    const skipped = Object.fromEntries(validationJobs.server.map((job) => [job, { result: "skipped" }]))
    expect(() => checkResults("server", { changes: { result: "success" }, ...skipped }, [])).not.toThrow()
    expect(() => checkResults("server", { changes: { result: "success" }, ...skipped })).toThrow()
    expect(() => checkResults("server", { changes: { result: "failure" }, ...skipped }, [])).toThrow()
  })
})

describe("CI selection", () => {
  const contracts = "workflow-and-release-contracts"
  const every = validationJobs.integrations

  it("runs only the jobs a pull request's files can affect", () => {
    for (const [files, jobs] of [
      [["apple/InlineKit/Sources/InlineKit/Database.swift", "android/app/build.gradle.kts", "AGENTS.md"], []],
      [["cli/src/main.rs", "crates/sdk/src/lib.rs", "Cargo.lock"], ["rust-workspace", "rust-lint"]],
      [["conformance/realtime/lanes.json"], ["rust-workspace", "rust-lint"]],
      [["web/src/app.tsx"], ["web", "web-browser"]],
      [["web/packages/config/src/index.ts"], ["web", "web-browser", "landing"]],
      [["landing/src/docs/content/a.md"], ["landing"]],
      [["server/src/index.ts"], ["codex-plugin", "candidate-packages", "local-integration"]],
      [[".github/workflows/apple-validation.yml", "scripts/verify/lib/sim.ts"], []],
      [["cli/src/main.rs", "web/src/app.tsx"], ["rust-workspace", "rust-lint", "web", "web-browser"]],
    ] as const) expect(selectIntegrationJobs([...files]).sort(), files.join(",")).toEqual([...jobs, contracts].sort())
  })

  it("runs every job for shared, unknown and workspace files, and when nothing is known", () => {
    for (const file of ["packages/sdk/src/index.ts", "plugins/openclaw/src/index.ts", "proto/core.proto", "skills/inline/SKILL.md", "bun.lock",
      "package.json", "web/package.json", "cli/package.json", ".oxlintrc.json", "scripts/ci/validation-gates.mjs", "scripts/new-tool.ts",
      ".github/workflows/integrations.yml", "brand-new/file.ts"]) {
      expect(selectIntegrationJobs(["apple/a.swift", file]), file).toEqual(every)
    }
    expect(selectIntegrationJobs([])).toEqual(every)
  })

  it("checks the website's source links when a file is removed", () => {
    expect(selectIntegrationJobs(["cli/src/old.rs"], ["cli/src/old.rs"])).toContain("landing")
  })

  it("selects the jobs that build what a selected job downloads", () => {
    const { jobs } = parse(readFileSync(path.join(repoRoot, ".github/workflows/integrations.yml"), "utf8"))
    for (const { paths, jobs: selected } of integrationRules) {
      for (const job of selected) {
        for (const need of [jobs[job].needs].flat()) if (need !== "changes") expect(selected, `${paths[0]} ${job}`).toContain(need)
      }
    }
    for (const job of every) {
      expect([jobs[job].needs].flat(), job).toContain("changes")
      expect(jobs[job].if, job).toBe(`contains(fromJSON(needs.changes.outputs.selected), '${job}')`)
    }
  })

  it("runs the Rust tests for every server file they read", () => {
    const sources = Bun.spawnSync(["git", "grep", "-hoE", 'server_source\\("[^"]+"\\)', "--", "cli", "crates"], { cwd: repoRoot }).stdout.toString()
    const files = [...sources.matchAll(/"([^"]+)"/g)].map((match) => match[1])
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) expect(selectIntegrationJobs([file]), file).toContain("rust-workspace")
  })

  it("reads a pull request's changes from its merge commit, and refuses any other commit", () => {
    const answers = (diff: string) => (...args: string[]) => args[0] === "diff" ? diff : "sha"
    expect(mergeCommitFiles(answers("M\0cli/a.rs\0D\0web/old.ts\0A\0web/new.ts\0"))).toEqual({ files: ["cli/a.rs", "web/old.ts", "web/new.ts"], removed: ["web/old.ts"] })
    expect(mergeCommitFiles(answers(""))).toEqual({ files: [], removed: [] })
    expect(() => mergeCommitFiles((...args: string[]) => { if (args[0] === "rev-parse") throw new Error("not a merge"); return "" })).toThrow()
  })

  it("accepts skips only when the selector chose them", () => {
    const needs = Object.fromEntries(["changes", ...every].map((job) => [job, { result: ["changes", contracts].includes(job) ? "success" : "skipped" }]))
    expect(() => checkResults("integrations", needs, [contracts])).not.toThrow()
    expect(() => checkResults("integrations", needs, [contracts, "web"])).toThrow()
    expect(() => checkResults("integrations", needs)).toThrow()
    expect(() => checkResults("integrations", { ...needs, changes: { result: "failure" } }, [contracts])).toThrow()
  })
})
