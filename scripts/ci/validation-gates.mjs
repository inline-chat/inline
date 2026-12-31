import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"

export const validationJobs = {
  apple: ["contracts", "swift-main", "swift-utilities", "macos-app", "ios-app"],
  integrations: ["landing", "codex-plugin", "mcp", "openclaw", "openclaw-source", "hermes", "chat-sdk", "shared-packages", "rust-workspace", "rust-lint", "workflow-and-release-contracts", "candidate-packages", "packed-consumers", "openclaw-admission", "hermes-admission", "local-integration", "web", "web-browser"],
  server: ["checks", "shard", "test", "container", "container-arm"],
}

export const appleSwiftPackages = {
  "swift-main": ["InlineKit", "InlineUI", "InlineIOSUI", "InlineMacUI"],
  "swift-utilities": ["InlineMacSidebarModel", "InlineThumbnailing", "InlineSyntaxHighlighting", "InlineMacScripting", "InlineMath", "MemojiKit", "InlineDevCompanion", "InlineMessageLayout", "InlineTimeline", "InlineWebWidget", "InlineContextMenu", "InlineTranslation", "InlineSpeech"],
}

// Every lane re-runs when the workflow, the gate or the Apple CI scripts change.
const appleCommonInputs = [".github/workflows/apple-validation.yml", "scripts/ci/validation-gates.mjs", "scripts/apple/", ".swift-version"]

// Apple directories that neither app scheme compiles. Anything not listed here,
// including new top-level apple/ directories, counts as an input to both apps.
const appleNonAppDirs = ["InlineMessageTests", "InlineDevCompanion", "InlineOnboardingGallery", "TimelineLab", "TimelineMacLab", "TimelineScrollLab", "ContextMenuLab", "ci_scripts", "Icons"]
const appleIOSOnlyDirs = ["InlineIOS", "InlineIOSUI", "InlineShareExtension", "InlineNotificationExtension", "InlineWidgetExtension", "InlineFocusExtension", "Vendor"]
const appleMacOnlyDirs = ["InlineMac", "InlineMacUI", "InlineMacSidebarModel", "InlineMacScripting", "MemojiKit", "InlineWebWidget", "InlineContextMenu", "InlineSpeech"]
// Local packages each app target links (Xcode package products). Their closure is
// never excluded from that app's inputs, even when a directory above says otherwise.
export const appleAppPackages = {
  "macos-app": ["InlineKit", "InlineUI", "InlineMacUI", "MemojiKit", "InlineSyntaxHighlighting", "InlineMacScripting", "InlineWebWidget", "InlineMessageLayout"],
  "ios-app": ["InlineKit", "InlineUI", "InlineIOSUI", "InlineMessageLayout", "InlineSyntaxHighlighting"],
}

/** Local SwiftPM dependencies (`path: "../X"`) of a package, transitively, including itself. */
export function localPackageClosure(packages, readManifest) {
  const seen = new Set()
  const visit = (name) => {
    if (seen.has(name)) return
    seen.add(name)
    const manifest = readManifest(name)
    if (manifest === undefined) throw new Error(`missing manifest for ${name}`)
    for (const match of manifest.matchAll(/path:\s*"\.\.\/([A-Za-z0-9_-]+)"/g)) visit(match[1])
  }
  packages.forEach(visit)
  return [...seen].sort()
}

/**
 * Input path rules per Apple lane: `include` prefixes and `exclude` prefixes.
 * A file is an input when it starts with an include prefix and no exclude prefix.
 */
export function appleLaneInputs(readManifest) {
  const packageDirs = (lane) => localPackageClosure(appleSwiftPackages[lane], readManifest).map((name) => `apple/${name}/`)
  const docs = (file) => /^apple\/(.*\/)?[^/]+\.md$/.test(file)
  const appExcludes = (lane, dirs) => {
    const linked = new Set(localPackageClosure(appleAppPackages[lane], readManifest))
    return dirs.filter((dir) => !linked.has(dir)).map((dir) => `apple/${dir}/`)
  }
  return {
    contracts: { include: [...appleCommonInputs, "apple/", "proto/", "scripts/", "package.json", "bun.lock"], exclude: [], ignore: () => false },
    // Swift secure-transport tests consume canonical trust roots from packages/protocol, the
    // realtime core replays the scripts in conformance, and the CLI installer tests verify the
    // CLI's signed channel fixture.
    "swift-main": { include: [...appleCommonInputs, ...packageDirs("swift-main"), "packages/protocol/", "conformance/", "cli/tests/fixtures/signed-channel.json"], exclude: [], ignore: docs },
    "swift-utilities": { include: [...appleCommonInputs, ...packageDirs("swift-utilities")], exclude: [], ignore: docs },
    // Its Release build links the Sparkle that this script pins and unpacks.
    "macos-app": { include: [...appleCommonInputs, "apple/", "packages/protocol/", "scripts/macos/fetch-sparkle.sh"], exclude: appExcludes("macos-app", [...appleNonAppDirs, ...appleIOSOnlyDirs]), ignore: docs },
    "ios-app": { include: [...appleCommonInputs, "apple/", "packages/protocol/"], exclude: appExcludes("ios-app", [...appleNonAppDirs, ...appleMacOnlyDirs]), ignore: docs },
  }
}

export function laneFiles(rules, files) {
  return files.filter((file) => rules.include.some((prefix) => file === prefix || (prefix.endsWith("/") && file.startsWith(prefix)))
    && !rules.exclude.some((prefix) => file.startsWith(prefix))
    && !rules.ignore(file))
}

/** `entries` are `git ls-tree -r` lines ("mode type sha\tpath"); returns a stable digest of the lane's inputs. */
export function appleLaneHashes(entries, readManifest) {
  const byPath = new Map(entries.map((line) => [line.slice(line.indexOf("\t") + 1), line]))
  const files = [...byPath.keys()].sort()
  return Object.fromEntries(Object.entries(appleLaneInputs(readManifest)).map(([lane, rules]) => [lane, digestTreeLines(laneFiles(rules, files).map((file) => byPath.get(file)))]))
}

/** Digest of `git ls-tree -r` lines, in the given (sorted path) order. Shared with `bun run check`. */
export function digestTreeLines(lines) {
  const hash = createHash("sha256")
  for (const line of lines) hash.update(`${line}\n`)
  return hash.digest("hex").slice(0, 32)
}

// App lanes build Debug only on pull requests; main and manual runs also build the
// shipping Release configuration. Package and contract lanes are the same everywhere.
export const appleAppLanes = ["macos-app", "ios-app"]
export function appleBuildMode(eventName, lane) {
  return appleAppLanes.includes(lane) && eventName === "pull_request" ? "debug" : "full"
}

// Agent branches validate locally with `bun run check` and land on main, where Apple
// Validation runs before any Tip. Their PRs run Apple lanes only with this label.
export const appleAgentBranchPrefixes = ["claude/", "codex/"]
export const appleOptInLabel = "apple-ci"
export function isUnlabelledAgentPullRequest({ headRef = "", labels = [] } = {}) {
  return appleAgentBranchPrefixes.some((prefix) => headRef.startsWith(prefix)) && !labels.includes(appleOptInLabel)
}

/**
 * Lanes still to run. A lane is skipped when a previous run already validated the
 * same inputs: on main that needs a full marker, on a pull request either kind.
 * Manual runs always qualify every lane.
 */
export function selectAppleLanes(eventName, markers, pullRequest = {}) {
  if (eventName === "workflow_dispatch") return validationJobs.apple
  if (eventName === "pull_request" && isUnlabelledAgentPullRequest(pullRequest)) return []
  return validationJobs.apple.filter((lane) => {
    const marker = markers?.[lane] ?? ""
    if (!marker) return true
    return appleBuildMode(eventName, lane) === "full" ? !marker.endsWith("-full") : false
  })
}

// A marker records that a lane passed on exactly these inputs. It is an artifact named
// after the lane, its input digest and its build mode, so main can find one a pull
// request saved, and the Actions cache filling up cannot evict it.
export function appleMarkerName(lane, hash, mode) {
  return `apple-lane-${lane}-${hash}-${mode}`
}

// Job names as they appear in the API; tests keep them equal to the workflow.
export const appleLaneJobNames = {
  contracts: "Apple source, scripts, and Swift protocol",
  "swift-main": "Swift packages (main)",
  "swift-utilities": "Swift packages (utilities)",
  "macos-app": "macOS app (Debug; Release on main)",
  "ios-app": "iOS device app (Debug; Release on main)",
}
const appleMarkerEvents = ["push", "pull_request", "workflow_dispatch"]

/**
 * The name of a trusted marker for this lane and digest, or "" when there is none.
 * Anyone can name an artifact, so its name proves nothing: a fork's pull request uploads
 * to this repository too. The run that made it must be Apple Validation on a branch of
 * this repository, its event must build the mode the marker claims, and the lane's own
 * job must have succeeded in it. `api(path)` returns a GitHub API response or throws.
 */
export async function findAppleMarker({ api, repository, repositoryId, lane, hash, modes }) {
  const ours = (id) => Number.isSafeInteger(id) && id === Number(repositoryId)
  for (const mode of modes) {
    const name = appleMarkerName(lane, hash, mode)
    const { artifacts } = await api(`repos/${repository}/actions/artifacts?name=${name}&per_page=100`)
    const candidates = artifacts.filter((artifact) => artifact.name === name && artifact.expired === false
      && ours(artifact.workflow_run?.repository_id) && ours(artifact.workflow_run?.head_repository_id))
    for (const { workflow_run: { id } } of candidates.slice(0, 3)) {
      const run = await api(`repos/${repository}/actions/runs/${id}`)
      if (!ours(run.repository?.id) || !ours(run.head_repository?.id) || run.path !== ".github/workflows/apple-validation.yml"
        || !appleMarkerEvents.includes(run.event) || appleBuildMode(run.event, lane) !== mode) continue
      // Every attempt: "re-run failed jobs" keeps a lane that passed in an earlier one.
      const { jobs } = await api(`repos/${repository}/actions/runs/${id}/jobs?filter=all&per_page=100`)
      if (jobs.some((job) => job.name === appleLaneJobNames[lane] && job.conclusion === "success")) return name
    }
  }
  return ""
}

/** Trusted markers for every lane. A lane whose lookup fails gets none, so it runs. */
export async function findAppleMarkers({ eventName, hashes, ...source }) {
  return Object.fromEntries(await Promise.all(validationJobs.apple.map(async (lane) => {
    const modes = appleBuildMode(eventName, lane) === "full" ? ["full"] : ["debug", "full"]
    try {
      return [lane, await findAppleMarker({ ...source, lane, hash: hashes[lane], modes })]
    } catch (error) {
      console.log(`${lane}: marker lookup failed (${error instanceof Error ? error.message : error}); the lane runs`)
      return [lane, ""]
    }
  })))
}

function githubApi(token, signal) {
  return async (path) => {
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
      signal,
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return response.json()
  }
}

// Paths no server job reads. Any package.json still counts: workspace manifests
// shape bun.lock and the server image's pruned workspace.
export const serverIgnoredPrefixes = ["apple/", "cli/", "crates/", "vendor/", "landing/", "web/", "plugins/", "skills/", ".agents/", ".codex/", ".github/", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"]
const serverAlwaysInputs = [".github/workflows/server-test.yml", "scripts/ci/validation-gates.mjs"]
const serverDocOnly = (file) => file.endsWith(".md") && !["server/", "packages/", "scripts/"].some((prefix) => file.startsWith(prefix))

/** Whether a pull request's changed files (old and new paths) touch any server input. */
export function serverInputsChanged(files) {
  return files.some((file) => serverAlwaysInputs.includes(file) || path.posix.basename(file) === "package.json" ||
    !(serverDocOnly(file) || serverIgnoredPrefixes.some((prefix) => file === prefix || (prefix.endsWith("/") && file.startsWith(prefix)))))
}

/** Changed paths of a pull request (merge base to head); throws when GitHub truncates the list. */
export async function pullRequestFiles(repository, base, head, token, fetcher = fetch) {
  const response = await fetcher(`https://api.github.com/repos/${repository}/compare/${base}...${head}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new Error(`compare returned HTTP ${response.status}`)
  const body = await response.json()
  // The compare API lists at most 300 files; a longer list may be incomplete.
  if (!Array.isArray(body.files) || body.files.length >= 300) throw new Error("changed file list missing or truncated")
  return body.files.flatMap((file) => [file.filename, file.previous_filename]).filter((file) => typeof file === "string")
}

// Which CI jobs each part of the repository can break, on pull requests. A file adds the
// jobs of every rule it matches; one that matches no rule (packages/, plugins/, proto/,
// scripts/, skills/, lockfiles, new directories) runs every job. Main runs every job for
// every commit, so releases and deploys never depend on this list.
const rustJobs = ["rust-workspace", "rust-lint"]
export const integrationRules = [
  { paths: ["apple/", "android/"], jobs: [] },
  { paths: ["cli/", "crates/", "conformance/", "vendor/", ".cargo/", "Cargo.toml", "Cargo.lock", "rust-toolchain.toml"], jobs: rustJobs },
  { paths: ["web/"], jobs: ["web", "web-browser"] },
  // The website compiles the web app's shared config from source.
  { paths: ["landing/", "web/packages/config/"], jobs: ["landing"] },
  // The packed adapters run against the server; the Docker checks read its Dockerfile.
  { paths: ["server/"], jobs: ["candidate-packages", "local-integration", "codex-plugin"] },
  // The CLI's limits test reads these two files.
  { paths: ["server/src/modules/encryption/limits.ts", "server/src/modules/message/blockContent.ts"], jobs: ["rust-workspace"] },
  // Only the contracts job, which always runs, reads other workflows and app tooling.
  { paths: [".github/", "scripts/android/", "scripts/apple/", "scripts/check/", "scripts/ios/", "scripts/l10n/", "scripts/macos/", "scripts/verify/"], jobs: [] },
]
const integrationAlwaysJobs = ["workflow-and-release-contracts"]
const integrationInputs = [".github/workflows/integrations.yml"]
const under = (file, prefix) => file === prefix || (prefix.endsWith("/") && file.startsWith(prefix))

/** CI jobs a pull request's changed files (old and new paths) can affect. */
export function selectIntegrationJobs(files, removed = []) {
  const selected = new Set(integrationAlwaysJobs)
  // The website's docs check fails when a repository file they link to is gone.
  if (removed.length > 0) selected.add("landing")
  for (const file of files) {
    // Workspace manifests shape the lockfile and every install.
    if (integrationInputs.includes(file) || path.posix.basename(file) === "package.json") return validationJobs.integrations
    if (/^[^/]+\.md$/.test(file)) continue
    const rules = integrationRules.filter((rule) => rule.paths.some((prefix) => under(file, prefix)))
    if (rules.length === 0) return validationJobs.integrations
    for (const job of rules.flatMap((rule) => rule.jobs)) selected.add(job)
  }
  return files.length === 0 ? validationJobs.integrations : validationJobs.integrations.filter((job) => selected.has(job))
}

/**
 * Changed paths of the pull request merge commit GitHub checks out: its first parent is the
 * base branch. Reads Git, so the list is never truncated. Throws on any other commit.
 */
export function mergeCommitFiles(git) {
  git("rev-parse", "--verify", "--quiet", "HEAD^2")
  const fields = git("diff", "--name-status", "--no-renames", "-z", "HEAD^1", "HEAD").split("\0").slice(0, -1)
  const changes = fields.flatMap((status, index) => index % 2 === 0 ? [{ status, file: fields[index + 1] }] : [])
  return { files: changes.map(({ file }) => file), removed: changes.filter(({ status }) => status === "D").map(({ file }) => file) }
}

const selectorKinds = ["apple", "server", "integrations"]

export function checkResults(kind, needs, selected = validationJobs[kind]) {
  const jobs = validationJobs[kind]
  if (!jobs) throw new Error(`unknown validation workflow: ${kind}`)
  if (!Array.isArray(selected) || new Set(selected).size !== selected.length || selected.some((job) => !jobs.includes(job))) {
    throw new Error("invalid selected job inventory")
  }
  const expected = selectorKinds.includes(kind) ? ["changes", ...jobs] : jobs
  if (JSON.stringify(Object.keys(needs).sort()) !== JSON.stringify([...expected].sort())) throw new Error("validation dependency inventory differs from policy")
  for (const job of expected) {
    const result = needs[job]?.result
    const intentionalSkip = selectorKinds.includes(kind) && job !== "changes" && !selected.includes(job)
    if (result !== "success" && !(intentionalSkip && result === "skipped")) throw new Error(`${job}: ${result ?? "missing result"}`)
  }
}

const outputName = (lane) => lane.replaceAll("-", "_")

function writeOutputs(lines) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`)
  else console.log(lines.join("\n"))
}

function summarize(text) {
  console.log(text)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`)
}

function readRepoManifest(name) {
  const file = path.join("apple", name, "Package.swift")
  return existsSync(file) ? readFileSync(file, "utf8") : undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2]
  if (command === "select-apple") {
    const eventName = process.env.GITHUB_EVENT_NAME ?? "push"
    const entries = execFileSync("git", ["ls-tree", "-r", "--full-tree", "HEAD"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\n").filter(Boolean)
    const hashes = appleLaneHashes(entries, readRepoManifest)
    let pullRequest = {}
    try {
      const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")).pull_request
      if (pr) pullRequest = { headRef: pr.head?.ref ?? "", labels: (pr.labels ?? []).map((label) => label.name) }
    } catch {}
    // Look markers up only when they can change the plan.
    const markers = selectAppleLanes(eventName, {}, pullRequest).length === 0 || eventName === "workflow_dispatch" ? {} : await findAppleMarkers({
      eventName,
      hashes,
      repository: process.env.GITHUB_REPOSITORY,
      repositoryId: process.env.GITHUB_REPOSITORY_ID,
      // One deadline for the whole lookup, well inside the job's own.
      api: githubApi(process.env.GH_TOKEN ?? "", AbortSignal.timeout(60_000)),
    })
    const selected = selectAppleLanes(eventName, markers, pullRequest)
    // The name each lane's marker gets if it passes in this run.
    writeOutputs(validationJobs.apple.map((lane) => `marker_${outputName(lane)}=${appleMarkerName(lane, hashes[lane], appleBuildMode(eventName, lane))}`))
    writeOutputs([`selected=${JSON.stringify(selected)}`, `run=${selected.length > 0}`])
    if (eventName === "pull_request" && isUnlabelledAgentPullRequest(pullRequest)) {
      summarize(`Apple validation skipped for agent branch ${pullRequest.headRef}: it validates with \`bun run check\` and on main after landing. Add the \`${appleOptInLabel}\` label to run it here.\n`)
      process.exit(0)
    }
    const rows = validationJobs.apple.map((lane) => `| ${lane} | ${selected.includes(lane) ? `runs (${appleBuildMode(eventName, lane)})` : "already validated"} | ${markers[lane] || "—"} |`)
    summarize([`Apple validation (${eventName}): ${selected.length} of ${validationJobs.apple.length} lanes run.`, "", "| Lane | Plan | Reused marker |", "|---|---|---|", ...rows, ""].join("\n"))
  } else if (command === "select-server") {
    // Pull requests that touch no server input skip every server job. Anything
    // else, or any doubt about the changed files, validates everything.
    const eventName = process.env.GITHUB_EVENT_NAME ?? "push"
    let run = true
    let reason = `${eventName} runs validate everything`
    if (eventName === "pull_request") {
      try {
        const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? "", "utf8")).pull_request
        const files = await pullRequestFiles(process.env.GITHUB_REPOSITORY ?? "", pr.base.sha, pr.head.sha, process.env.GH_TOKEN ?? "")
        run = serverInputsChanged(files)
        reason = run ? "the pull request changes server inputs" : `none of the ${files.length} changed paths is a server input`
      } catch (error) {
        reason = `changed files unavailable (${error instanceof Error ? error.message : error}); validating everything`
      }
    }
    writeOutputs([`run=${run}`])
    summarize(`Server validation (${eventName}): ${run ? "runs" : "skipped"}; ${reason}.\n`)
  } else if (command === "select-integrations") {
    // Pull requests run the jobs their files can affect; anything else runs them all.
    const eventName = process.env.GITHUB_EVENT_NAME ?? "push"
    let selected = validationJobs.integrations
    let reason = `${eventName} runs validate everything`
    if (eventName === "pull_request") {
      try {
        const { files, removed } = mergeCommitFiles((...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }))
        selected = selectIntegrationJobs(files, removed)
        reason = `${files.length} changed paths`
      } catch (error) {
        reason = `changed files unavailable (${error instanceof Error ? error.message : error}); validating everything`
      }
    }
    writeOutputs([`selected=${JSON.stringify(selected)}`])
    const skipped = validationJobs.integrations.filter((job) => !selected.includes(job))
    summarize(`CI (${eventName}): ${selected.length} of ${validationJobs.integrations.length} jobs run; ${reason}.\n\nRun: ${selected.join(", ")}\n\nSkipped: ${skipped.join(", ") || "none"}\n`)
  } else if (command === "apple-lane-files") {
    // Local debugging: which tracked files feed a lane.
    const lane = process.argv[3]
    const rules = appleLaneInputs(readRepoManifest)[lane]
    if (!rules) throw new Error(`unknown lane ${lane}`)
    const files = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\n").filter(Boolean)
    console.log(laneFiles(rules, files).join("\n"))
  } else {
    const kind = command
    const selected = kind === "server" && process.env.SERVER_RUN !== undefined
      ? process.env.SERVER_RUN === "true" ? validationJobs.server : []
      : process.env.SELECTED_JOBS === undefined ? validationJobs[kind] : JSON.parse(process.env.SELECTED_JOBS)
    checkResults(kind, JSON.parse(process.env.RESULTS_JSON ?? "{}"), selected)
    console.log(`${kind}: every selected validation job passed`)
  }
}

/** Apple directories that hold a SwiftPM package (used by tests to keep the lane map complete). */
export function applePackageDirs(root = "apple") {
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, "Package.swift"))).map((entry) => entry.name).sort()
}
