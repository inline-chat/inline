import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { parse } from "yaml"

const root = path.resolve(import.meta.dir, "../..")
type Step = { name?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> }
const workflow = (name: string) => parse(readFileSync(path.join(root, ".github/workflows", name), "utf8")) as {
  jobs: Record<string, { steps: Step[] }>
}
describe("tag release workflow boundaries", () => {
  it("qualifies tags with trusted main before candidate code or publishing privileges", () => {
    for (const [file, job] of [["npm-publish.yml", "prepare"], ["cli-release.yml", "select"]]) {
      const parsed = workflow(file) as any
      const select = parsed.jobs[job!]
      const steps = select.steps as Step[]
      const gate = steps.findIndex((step) => step.run?.includes("scripts/ci/assert-release-commit.mjs"))
      expect(gate).toBeGreaterThan(0)
      expect(steps[0]?.with?.ref).toBe("main")
      expect(steps[0]?.with?.["persist-credentials"]).toBe(false)
      expect(select.environment).toBeUndefined()
      expect(parsed.permissions["id-token"]).toBeUndefined()
      for (const step of steps.slice(0, gate)) expect(step.run || "").not.toMatch(/\b(?:bun|npm) install\b/)
      expect(parsed.concurrency).toMatchObject({ "cancel-in-progress": false, queue: "max" })
    }
  })

  it("only the npm publisher gets OIDC and installs the checked artifact without lifecycle scripts", () => {
    const npm = workflow("npm-publish.yml") as any
    expect(npm.on.push.tags).toHaveLength(7)
    expect(npm.on.workflow_dispatch).toBeUndefined()
    expect(npm.jobs.publish.environment).toBe("npm-publish")
    expect(npm.jobs.publish.permissions["id-token"]).toBe("write")
    expect(npm.jobs.publish.needs).toBe("prepare")
    expect(npm.jobs.publish.concurrency).toMatchObject({ queue: "max", "cancel-in-progress": false })
    const source = npm.jobs.publish.steps.map((step: Step) => step.run || "").join("\n")
    expect(source).not.toMatch(/bun install|npm install(?! --global npm@)/)
    expect(source).toContain("scripts/ci/publish-npm-release.mjs")
    const steps = npm.jobs.prepare.steps as Step[]
    const dependencies = steps.findIndex((step) => step.run?.includes("bun install"))
    const metadata = steps.findIndex((step) => step.run?.includes("npm-release-preflight.mjs"))
    expect(metadata).toBeGreaterThan(-1)
    expect(dependencies).toBeGreaterThan(metadata)
    const install = steps.find((step) => step.name === "Install exact packed artifact outside the workspace")!
    expect(install.run).toContain('if [[ "$PACKAGE_KEY" == openclaw ]]')
    expect(install.run).toContain("devDependencies.openclaw")
    expect(install.run).toContain('"${host[@]}"')
    expect(npm.jobs.summary.needs).toEqual(["prepare", "publish"])
  })
})

describe("Apple release outcomes", () => {
  const sha = "a".repeat(40)
  const mac = workflow("macos-tip-nightly.yml").jobs.summary.steps.find((step) => step.run)!.run!
  const ios = workflow("ios-early-testers.yml").jobs.release.steps.find((step) => step.name?.startsWith("Report published"))!.run!
  const report = (script: string, env: Record<string, string>) => {
    const directory = mkdtempSync(path.join(tmpdir(), "inline-release-outcome-"))
    const summary = path.join(directory, "summary.md")
    try {
      const result = Bun.spawnSync(["bash", "-e", "-c", script], {
        cwd: root, env: { ...process.env, SHA: sha, GITHUB_STEP_SUMMARY: summary, ...env },
      })
      return { exitCode: result.exitCode, annotation: result.stdout.toString(), summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  for (const [outcome, label] of [["already-current", "Already current"], ["deferred", "Deferred"], ["blocked", "Blocked"]]) {
    it(`reports ${outcome} when the publisher is skipped`, () => {
      for (const [script, env] of [
        [mac, { SELECT_RESULT: "success", RELEASE_RESULT: "skipped", SHOULD_RELEASE: "false", OUTCOME: outcome, REASON: "candidate gate reason" }],
        [ios, { GATE_RESULT: "success", PUBLISH_RESULT: "skipped", SHOULD_RELEASE: "false", GATE_OUTCOME: outcome, REASON: "candidate gate reason", PUBLISH_OUTCOME: "", BUILD: "" }],
      ] as const) {
        const result = report(script, env)
        expect(result.exitCode).toBe(0)
        expect(result.summary).toContain(`: ${label} — candidate gate reason`)
        expect(result.summary).toContain(sha)
        expect(result.summary).not.toContain(": Published")
        expect(result.annotation).toContain(outcome === "blocked" ? "::error" : "::notice")
      }
    })
  }

  it("reports publication only after the publishing job succeeds", () => {
    const macResult = report(mac, { SELECT_RESULT: "success", RELEASE_RESULT: "success", SHOULD_RELEASE: "true", OUTCOME: "release", REASON: "selected" })
    expect(macResult.exitCode).toBe(0)
    expect(macResult.summary).toContain("macOS tip: Published")
    const beta = report(mac, { MACOS_RELEASE_CHANNEL: "beta", SELECT_RESULT: "success", RELEASE_RESULT: "success", SHOULD_RELEASE: "true", OUTCOME: "release", REASON: "selected" })
    expect(beta.exitCode).toBe(0)
    expect(beta.summary).toContain("macOS beta: Published")
    expect(beta.summary).toContain("verified on the beta feed")
    for (const outcome of ["published", "already-current"]) {
      const result = report(ios, { GATE_RESULT: "success", PUBLISH_RESULT: "success", SHOULD_RELEASE: "true", GATE_OUTCOME: "release", REASON: "selected", PUBLISH_OUTCOME: outcome, BUILD: "42" })
      expect(result.exitCode).toBe(0)
      expect(result.summary).toContain(outcome === "published" ? "iOS Early Testers: Published" : "iOS Early Testers: Already current")
      expect(result.summary).toContain("Build 42")
    }
  })

  it("reports selection and publishing failures without claiming a release", () => {
    for (const [script, env] of [
      [mac, { SELECT_RESULT: "failure", RELEASE_RESULT: "skipped", SHOULD_RELEASE: "", OUTCOME: "", REASON: "" }],
      [mac, { SELECT_RESULT: "success", RELEASE_RESULT: "failure", SHOULD_RELEASE: "true", OUTCOME: "release", REASON: "selected" }],
      [ios, { GATE_RESULT: "failure", PUBLISH_RESULT: "skipped", SHOULD_RELEASE: "", GATE_OUTCOME: "", REASON: "", PUBLISH_OUTCOME: "", BUILD: "" }],
      [ios, { GATE_RESULT: "success", PUBLISH_RESULT: "failure", SHOULD_RELEASE: "true", GATE_OUTCOME: "release", REASON: "selected", PUBLISH_OUTCOME: "", BUILD: "" }],
    ] as const) {
      const result = report(script, env)
      expect(result.exitCode).toBe(0)
      expect(result.summary).toContain(": Failed —")
      expect(result.annotation).toContain("::error")
      expect(result.summary).not.toContain(": Published")
      expect(result.summary).not.toContain("resumes the same")
    }
  })
})

describe("Apple manual release boundaries", () => {
  it("beta reuses the macOS publisher and its apple environment with a fixed channel", () => {
    const beta = workflow("macos-beta.yml") as any
    expect(Object.keys(beta.on)).toEqual(["workflow_dispatch"])
    expect(beta.jobs.release.with).toEqual({ channel: "beta" })
    expect(beta.jobs.release.uses).toBe("./.github/workflows/macos-tip-nightly.yml")
    expect(beta.jobs.release.if).toContain("refs/heads/main")
    const mac = workflow("macos-tip-nightly.yml") as any
    expect(mac.jobs.select.environment).toBeUndefined()
    expect(mac.jobs.release.environment).toBe("apple")
    expect(mac.concurrency["cancel-in-progress"]).toBe(false)
    const steps = mac.jobs.release.steps as Step[]
    expect(steps[0]?.with?.ref).toBe("${{ needs.select.outputs.sha }}")
    expect(mac.jobs.release.env.INLINE_NIGHTLY_MAIN_SHA).toBe("${{ needs.select.outputs.sha }}")
    const qualify = steps.findIndex(step => step.run?.includes("mode=qualify-macos"))
    const install = steps.findIndex(step => step.run?.includes("bun install"))
    expect(qualify).toBeGreaterThan(0)
    expect(install).toBeGreaterThan(qualify)
    const publisher = steps.find(step => step.run?.includes("bun --no-env-file scripts/macos/release-app.ts"))!.run!
    expect(publisher).toContain('--channel "$MACOS_RELEASE_CHANNEL" --source-commit "$EXPECTED_SHA"')
    expect(workflow("ios-early-testers.yml").jobs.release).toMatchObject({ environment: "apple" })
  })

  it("jobs that build the published server images pin every action and restore no Bun binary", () => {
    const jobs = Object.entries((workflow("server-test.yml") as any).jobs as Record<string, { steps: (Step & { uses?: string; if?: string })[] }>)
      .filter(([, job]) => job.steps.some(step => step.if?.includes("inputs.publish_image") && step.uses?.startsWith("actions/upload-artifact@")))
    expect(jobs.length).toBe(2)
    for (const [name, job] of jobs) {
      for (const step of job.steps.filter(step => step.uses)) {
        expect(step.uses, name).toMatch(/@[0-9a-f]{40}$/)
        if (step.uses!.startsWith("actions/checkout@")) expect(step.with?.["persist-credentials"], name).toBe(false)
        if (step.uses!.startsWith("oven-sh/setup-bun@")) expect(step.with?.["no-cache"], name).toBe(true)
      }
    }
  })

  it("release builds restore nothing from the shared actions cache", () => {
    // Any workflow on main can write cache entries, so a restored entry could carry code
    // into a job that signs or publishes.
    for (const file of ["cli-release.yml", "macos-tip-nightly.yml"]) {
      const source = readFileSync(path.join(root, ".github/workflows", file), "utf8")
      expect(source).not.toMatch(/Swatinem\/rust-cache|actions\/cache[@/]|mlugg\/setup-zig/)
      for (const [name, job] of Object.entries(workflow(file).jobs)) {
        for (const step of (job.steps ?? []) as (Step & { uses?: string })[]) {
          if (step.uses?.startsWith("oven-sh/setup-bun@")) expect(step.with?.["no-cache"], `${file} ${name}`).toBe(true)
        }
      }
    }
  })

  it("the Linux CLI build links with a pinned Zig whose checksum is checked", () => {
    const steps = (workflow("cli-release.yml") as any).jobs["build-linux"].steps as Step[]
    const install = steps.findIndex(step => step.run?.includes("bash scripts/ci/install-zig.sh"))
    expect(install).toBeGreaterThan(0)
    expect(install).toBeLessThan(steps.findIndex(step => step.name === "Build Target"))
    const script = readFileSync(path.join(root, "scripts/ci/install-zig.sh"), "utf8")
    expect(script).toMatch(/^version=\d+\.\d+\.\d+$/m)
    expect(script.match(/expected=[0-9a-f]{64}\b/g)).toHaveLength(2)
  })

  it("the macOS publisher keeps secrets in the steps that use them and installs pinned tools", () => {
    const mac = workflow("macos-tip-nightly.yml") as any
    const release = mac.jobs.release
    expect(JSON.stringify(mac.env ?? {})).not.toMatch(/secrets\.|github\.token/)
    expect(JSON.stringify(release.env)).not.toMatch(/secrets\.|github\.token/)
    const steps = release.steps as Step[]
    expect(steps[0]?.with?.["persist-credentials"]).toBe(false)
    const withSecrets = steps.filter(step => JSON.stringify(step.env ?? {}).includes("secrets."))
    expect(withSecrets.map(step => step.name)).toEqual(["Import Developer ID certificate", "Publish the frozen channel release"])
    const install = steps.find(step => step.name === "Install release tools")!.run!
    expect(install).not.toContain("npm install")
    expect(install).toContain("npm ci --prefix scripts/macos/dmg --ignore-scripts")
    const lock = JSON.parse(readFileSync(path.join(root, "scripts/macos/dmg/package-lock.json"), "utf8"))
    expect(lock.packages["node_modules/create-dmg"].version).toBe("8.1.0")
    const scripted = Object.entries(lock.packages as Record<string, { hasInstallScript?: boolean }>)
      .filter(([, entry]) => entry.hasInstallScript)
      .map(([name]) => name.replace("node_modules/", ""))
      .sort()
    expect(install).toContain(`npm rebuild --prefix scripts/macos/dmg ${scripted.join(" ")}\n`)
    expect(steps.find(step => step.name === "Import Developer ID certificate")!.run).toContain(`trap 'rm -f "$certificate_path"' EXIT`)
    // The checkout keeps no token, so the tag push depends on this step's token and helper,
    // and is proven before release-app.ts builds and publishes.
    const publish = steps.find(step => step.name === "Publish the frozen channel release")!
    expect(publish.env?.GH_TOKEN).toBe("${{ github.token }}")
    const run = publish.run!
    expect(run).toContain("export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=credential.https://github.com.helper GIT_CONFIG_VALUE_0='!gh auth git-credential'")
    const dryRun = run.indexOf('git push --dry-run --force origin "$EXPECTED_SHA:refs/tags/$MACOS_RELEASE_CHANNEL"')
    expect(dryRun).toBeGreaterThan(run.indexOf("export GIT_CONFIG_COUNT"))
    expect(dryRun).toBeLessThan(run.indexOf("scripts/macos/release-app.ts"))
    for (const name of ["Verify checkout is still a green main commit", "Verify published GitHub and Sparkle state"]) {
      expect(steps.find(step => step.name === name)!.env?.GH_TOKEN, name).toBe("${{ github.token }}")
    }
  })
})
