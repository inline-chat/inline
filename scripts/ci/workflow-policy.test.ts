import { describe, expect, it } from "bun:test"
import { readFileSync } from "node:fs"
import path from "node:path"
import { parse } from "yaml"

const root = path.resolve(import.meta.dir, "../..")
const read = (relative: string) => readFileSync(path.join(root, relative), "utf8")
const workflow = (name: string) => parse(read(`.github/workflows/${name}`)) as {
  on: Record<string, unknown>
  permissions: Record<string, string>
  jobs: Record<string, { runs_on?: string; permissions?: Record<string, string>; needs?: string | string[]; steps?: Array<{ run?: string }> }>
}

describe("public CI contracts", () => {
  it("pins Bun and Rust to the repository toolchain policy", () => {
    const bun = JSON.parse(read("package.json")).packageManager
    expect(bun).toBe("bun@1.4.4")
    expect(read("rust-toolchain.toml")).toContain('channel = "1.96.0"')
    for (const name of ["integrations.yml", "apple-validation.yml"]) {
      const source = read(`.github/workflows/${name}`)
      for (const match of source.matchAll(/bun-version:\s*['"]?([^\s'"#]+)/g)) {
        expect(match[1], name).toBe("1.4.4")
      }
    }
  })

  it("never cancels an in-progress Apple or server run on main", () => {
    for (const name of ["apple-validation.yml", "server-test.yml"]) {
      expect((workflow(name) as unknown as { concurrency: Record<string, string> }).concurrency["cancel-in-progress"], name).toBe("${{ github.event_name == 'pull_request' }}")
    }
  })

  it("keeps integration, server, and Apple PR jobs read-only", () => {
    for (const name of ["integrations.yml", "apple-validation.yml", "server-test.yml"]) {
      const parsed = workflow(name)
      expect(parsed.on.pull_request, name).toBeDefined()
      expect(parsed.permissions.contents, name).toBe("read")
      expect(parsed.permissions["id-token"], name).toBeUndefined()
      expect((parsed.on.pull_request as Record<string, unknown> | undefined)?.paths, name).toBeUndefined()
    }
  })

  it("keeps all selected package and app gates visible", () => {
    const apple = workflow("apple-validation.yml")
    expect(Object.keys(apple.jobs).sort()).toEqual(["changes", "contracts", "ios-app", "macos-app", "required", "swift-main", "swift-utilities"])
    const source = read(".github/workflows/apple-validation.yml")
    for (const pkg of ["InlineKit", "InlineUI", "InlineIOSUI", "InlineMacUI", "InlineRealtimeCore",
      "InlineMacSidebarModel", "InlineThumbnailing", "InlineSyntaxHighlighting", "InlineMacScripting",
      "InlineMath", "MemojiKit", "InlineDevCompanion", "InlineMessageLayout", "InlineTimeline", "InlineWebWidget",
      "InlineContextMenu"]) {
      expect(source, pkg).toContain(pkg)
    }
    expect(source).not.toContain("platform=iOS Simulator")
    // Each lane runs only when selected, and its validated marker is saved by the required job.
    for (const lane of ["contracts", "swift-main", "swift-utilities", "macos-app", "ios-app"]) {
      expect(String((apple.jobs[lane] as { if?: string }).if), lane).toContain(`'${lane}')`)
      const saves = ((apple.jobs.required.steps ?? []) as Array<{ if?: string; with?: { name?: string } }>).filter((step) => step.if === `needs.${lane}.result == 'success'`)
      expect(saves.map((step) => step.with?.name), lane).toEqual([`\${{ needs.changes.outputs.marker_${lane.replaceAll("-", "_")} }}`])
    }
    // Only the selector may read other runs, and nothing in this workflow may write.
    expect(apple.permissions).toEqual({ contents: "read" })
    expect(Object.entries(apple.jobs).flatMap(([job, { permissions }]) => permissions ? [[job, permissions]] : [])).toEqual([["changes", { contents: "read", actions: "read" }]])
    // Both app lanes build what appleBuildMode says: Debug, and Release too on manual runs.
    expect(source.match(/APPLE_CI_CONFIGURATIONS: .*/g)).toEqual(Array(2).fill("APPLE_CI_CONFIGURATIONS: ${{ github.event_name == 'workflow_dispatch' && 'Debug Release' || 'Debug' }}"))
    const integrations = workflow("integrations.yml")
    for (const job of ["rust-workspace", "rust-lint", "shared-packages", "candidate-packages", "packed-consumers", "workflow-and-release-contracts"]) {
      expect(integrations.jobs[job], job).toBeDefined()
    }
  })

  it("retains ARM64 native CLI tests while the workspace owns AMD64 tests", () => {
    const cli = read(".github/workflows/cli-check.yml")
    expect(cli).toContain("dtolnay/rust-toolchain@1.96.0")
    expect(cli).toContain(". -> target")
    expect(cli).toContain("if: matrix.target == 'aarch64-unknown-linux-musl'")
    expect(cli).toContain("cargo test --locked --profile ci-test")
    expect(read(".github/workflows/integrations.yml")).toContain("cargo nextest run --workspace --all-targets --locked --cargo-profile ci-test")
    expect(workflow("integrations.yml").jobs.cli).toBeUndefined()
  })

  it("checks older harness versions on main's schedule, and only current ones on pull requests", () => {
    const harness = workflow("harness-compat.yml") as unknown as { on: Record<string, unknown>; jobs: Record<string, { strategy?: { matrix: { version: string } } }> }
    expect(harness.on.schedule).toBeDefined()
    for (const [job, floor] of [["codex", "0.146.0"], ["claude", "2.0.32"], ["opencode", "2.2.0"]] as const) {
      const version = harness.jobs[job].strategy?.matrix.version ?? ""
      expect(version, job).toContain(`github.event_name == 'pull_request' && '["latest"]' || '["latest", `)
      expect(version, job).toContain(`"${floor}"`)
    }
    // Release gates read both of these on main, where the Linux tests are not skipped.
    expect(read(".github/workflows/cli-update-qualification.yml")).toContain(`github.event_name == 'pull_request' && '["macos-26"]' || '["ubuntu-24.04", "macos-26"]'`)
  })

  it("lets only main write the large build caches", () => {
    for (const name of ["integrations.yml", "harness-compat.yml", "cli-check.yml", "cli-update-qualification.yml"]) {
      const source = read(`.github/workflows/${name}`)
      const caches = source.match(/Swatinem\/rust-cache@/g)?.length ?? 0
      expect(caches, name).toBeGreaterThan(0)
      expect(source.match(/save-if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/g)?.length, name).toBe(caches)
    }
  })

  it("does not expose publication workflows to pull requests", () => {
    for (const name of ["npm-publish.yml", "cli-release.yml", "server-deploy.yml", "macos-tip-nightly.yml", "ios-early-testers.yml"]) {
      expect(workflow(name).on.pull_request, name).toBeUndefined()
    }
  })

  it("limits tip releases to green main commits after CI completes", () => {
    const tip = workflow("macos-tip-nightly.yml")
    expect(tip.on.schedule).toBeDefined()
    expect(tip.on.workflow_dispatch).toBeDefined()
    expect(tip.on.workflow_run).toEqual({ workflows: ["Apple Validation", "CodeQL"], types: ["completed"], branches: ["main"] })
    const source = read(".github/workflows/macos-tip-nightly.yml")
    expect(source).toContain("github.ref == 'refs/heads/main'")
    expect(source).toContain("cancel-in-progress: false")
    expect(source).toContain("scripts/ci/nightly-tip-gate.py select")
    expect(source).toContain("mode=qualify-tip")
    expect(source).toContain('python3 scripts/ci/nightly-tip-gate.py "$mode"')
    expect(source).toContain("ref: ${{ needs.select.outputs.sha }}")
    expect(source).toContain("INLINE_NIGHTLY_MAIN_SHA: ${{ needs.select.outputs.sha }}")
    expect(tip.jobs.summary.needs).toEqual(["select", "release"])
    expect(source).toContain('scripts/ci/release-summary.sh "macOS ${MACOS_RELEASE_CHANNEL:-tip}"')
  })

  it("gates automatic internal iOS releases with trusted main scripts", () => {
    const ios = workflow("ios-early-testers.yml")
    expect(ios.on.schedule).toBeDefined()
    expect(ios.on.workflow_run).toEqual({ workflows: ["Apple Validation", "CodeQL"], types: ["completed"], branches: ["main"] })
    expect(ios.permissions.contents).toBe("read")
    const source = read(".github/workflows/ios-early-testers.yml")
    expect(source).toContain("github.ref == 'refs/heads/main'")
    expect(source).toContain("ref: main")
    expect(source).toContain("scripts/ci/nightly-tip-gate.py select-ios")
    expect(source).toContain("scripts/ci/release-summary.sh \"iOS Early Testers\"")
    expect(source).toContain("EXPECTED_SHA: ${{ steps.gate.outputs.sha }}")
    expect(source).not.toContain("download-artifact")
    expect(read("scripts/ci/ios-early-testers.mjs")).not.toContain("betaAppReviewSubmissions")
  })

  it("tests published Hermes compatibility regularly and gates the exact release artifact", () => {
    const scheduled = workflow("hermes-compatibility.yml")
    expect(scheduled.on.schedule).toBeDefined()
    expect(scheduled.on.workflow_dispatch).toBeDefined()
    expect(scheduled.permissions.contents).toBe("read")
    const monitor = read(".github/workflows/hermes-compatibility.yml")
    expect(monitor).toContain("host: [latest, main]")
    expect(monitor).toContain("check-hermes-admission.mjs --latest")
    expect(monitor).not.toContain("continue-on-error: true")
    const integration = read(".github/workflows/integrations.yml")
    expect(integration).toContain("host: ['v2026.9.14', 'v2026.9.21', 'v0.23.2']")
    expect(integration).not.toContain('pip" install "hermes-agent==')
    expect(integration).toContain("node scripts/ci/prepare-hermes-candidate.mjs")
    expect(read(".github/workflows/umbrel-compatibility.yml")).toContain("node scripts/ci/prepare-hermes-candidate.mjs")
    const publish = read(".github/workflows/npm-publish.yml")
    expect(publish).toContain("release-stage.mjs --dry-run --verify-source-bundle")
    expect(publish).not.toContain("prepare-hermes-candidate.mjs")
    expect(publish).toContain('check-hermes-admission.mjs --artifact "$HERMES_ARTIFACT"')
    expect(publish.indexOf("Validate exact Hermes release artifact against real host")).toBeLessThan(
      publish.indexOf("Retain the exact checked artifact and integrity receipt"),
    )
  })

  it("runs the dependency audit and the random Grid test daily, not in required checks", () => {
    for (const name of ["integrations.yml", "server-test.yml", "apple-validation.yml"]) {
      expect(read(`.github/workflows/${name}`), name).not.toMatch(/security-audit|GRID_STRESS_SEEDS/)
    }
    for (const [name, command] of [["dependency-audit.yml", "bun server/scripts/security-audit.ts"], ["grid-stress.yml", "--filter GridRoomServiceStressTests"]] as const) {
      const daily = workflow(name)
      expect(Object.keys(daily.on).sort(), name).toEqual(["schedule", "workflow_dispatch"])
      expect(daily.permissions, name).toEqual({ contents: "read" })
      expect(read(`.github/workflows/${name}`), name).toContain(command)
    }
    // The workflow finds the suite by these names, and the suite runs only when it is given seeds.
    const suite = read("apple/InlineKit/Tests/InlineGridTests/GridRoomServiceStressTests.swift")
    expect(suite).toContain("struct GridRoomServiceStressTests")
    expect(suite).toContain('"Grid rooms in random order"')
    expect(suite).toContain('.enabled(if: ProcessInfo.processInfo.environment["GRID_STRESS_SEEDS"] != nil')
  })

  it("keeps moving upstream hosts out of the CI that gates deploys, and on the compatibility schedules", () => {
    const ci = workflow("integrations.yml") as unknown as { jobs: Record<string, { "continue-on-error"?: unknown; strategy?: { matrix?: { host?: string[] } } }> }
    for (const [name, job] of Object.entries(ci.jobs)) {
      for (const host of job.strategy?.matrix?.host ?? []) expect(host, name).toMatch(/^v?\d/)
      expect(job["continue-on-error"], name).toBeUndefined()
    }
    const source = read(".github/workflows/integrations.yml")
    expect(source).not.toMatch(/install-hermes-host\.sh "\$RUNNER_TEMP\/hermes-host" latest|check-openclaw-admission\.mjs "[^"]+" latest/)
    for (const [file, moving] of [["hermes-compatibility.yml", "host: [latest, main]"], ["openclaw-compatibility.yml", "check-openclaw-admission.mjs \"$RUNNER_TEMP/inline-packages\" latest --candidate"]] as const) {
      const scheduled = workflow(file) as unknown as { on: Record<string, unknown>; jobs: Record<string, unknown> }
      expect(scheduled.on.schedule, file).toBeDefined()
      expect(scheduled.jobs.candidate, file).toBeDefined()
      expect(read(`.github/workflows/${file}`), file).toContain(moving)
    }
  })

})
