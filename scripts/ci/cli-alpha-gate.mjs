#!/usr/bin/env node
// Cuts automated CLI alphas from the newest green CLI change on main, the way the
// Tip and Early Testers gates release Apple builds. Runs from trusted main and never
// executes candidate code: it tags the selected commit and dispatches CLI Release,
// which requalifies the tag and stamps the alpha version at build time.
import { execFileSync } from "node:child_process"
import { appendFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { CLI_UPDATE_JOBS, REQUIRED_JOBS, ReleaseGateError, requireWorkflowJobs } from "./assert-release-commit.mjs"
import { compareVersions } from "./publish-npm-release.mjs"
import { canonicalSemver } from "./release-tag.mjs"

const REPOSITORY = "inline-chat/inline"
const SHA = /^[0-9a-f]{40}$/
const ALPHA = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-alpha\.(0|[1-9]\d*)$/
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
export const MIN_ALPHA_INTERVAL_MS = 3 * 60 * 60 * 1000
/** An unpublished alpha older than this is abandoned: a newer green change gets the next alpha. */
export const MAX_ALPHA_RESUME_MS = 12 * 60 * 60 * 1000
// Main is read a page at a time, back to the last tagged commit. The page limit only ends the
// walk when that commit is not in main's recent history (no CLI tag yet, or one from a branch).
const MAIN_COMMIT_PAGE = 100
const MAIN_COMMIT_PAGES = 10
const CI_WORKFLOW = "integrations.yml"
// Path-filtered to CLI inputs on main pushes, so its run marks a CLI change.
const CLI_CHANGE_WORKFLOW = "cli-update-qualification.yml"
const RELEASE_WORKFLOW = "cli-release.yml"
export const RELEASE = "release", CURRENT = "already-current", DEFERRED = "deferred", BLOCKED = "blocked"

export function github(resource, { method = "GET", body, missingOk = false } = {}) {
  const args = ["api", "--method", method, `repos/${REPOSITORY}/${resource}`]
  if (body) args.push("--input", "-")
  try {
    const output = execFileSync("gh", args, {
      encoding: "utf8", input: body ? JSON.stringify(body) : undefined, stdio: ["pipe", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024,
    })
    return output.trim() ? JSON.parse(output) : null
  } catch (error) {
    if (missingOk && /HTTP 404/.test(String(error.stderr))) return null
    throw error
  }
}

/** Next alpha above every CLI tag and the committed workspace version. */
export function nextAlphaVersion(tagVersions, committedVersion) {
  const base = [...tagVersions, committedVersion].filter(Boolean).sort(compareVersions).at(-1)
  if (!base) throw new ReleaseGateError("No CLI version to continue from")
  const alpha = ALPHA.exec(base)
  if (alpha) return `${alpha[1]}.${alpha[2]}.${alpha[3]}-alpha.${BigInt(alpha[4]) + 1n}`
  const stable = STABLE.exec(base)
  if (stable) return `${stable[1]}.${stable[2]}.${BigInt(stable[3]) + 1n}-alpha.1`
  throw new ReleaseGateError(`Newest CLI version ${base} is neither an alpha nor stable; continue it with release:cli`)
}

function cliTags(api) {
  const refs = api("git/matching-refs/tags/cli-v") ?? []
  const tags = []
  for (const ref of refs) {
    const tag = ref.ref.replace(/^refs\/tags\//, "")
    try { tags.push({ tag, version: canonicalSemver(tag.slice("cli-v".length)), object: ref.object }) } catch { /* not a release tag */ }
  }
  return tags.sort((a, b) => compareVersions(a.version, b.version))
}

/** Peel a tag ref to its commit, with the annotated tag's creation time when present. */
function peel(api, object) {
  let target = object, taggedAt = null
  for (let depth = 0; depth < 3; depth++) {
    if (target.type === "commit" && SHA.test(target.sha)) return { sha: target.sha, taggedAt }
    if (target.type !== "tag") break
    const tag = api(`git/tags/${target.sha}`)
    taggedAt ??= tag.tagger?.date ? Date.parse(tag.tagger.date) : null
    target = tag.object
  }
  throw new ReleaseGateError("A CLI tag did not resolve to a commit")
}

function latestMainPushRuns(api, workflow) {
  const runs = new Map()
  for (const run of api(`actions/workflows/${workflow}/runs?branch=main&event=push&per_page=100`).workflow_runs) {
    if (run.head_branch !== "main" || run.event !== "push" || run.head_repository?.full_name !== REPOSITORY) continue
    if (!runs.has(run.head_sha) || runs.get(run.head_sha).id < run.id) runs.set(run.head_sha, run)
  }
  return runs
}

/** Main's commits, newest first, down to the last tagged commit (not included). */
function* mainCommitsSince(api, tagged) {
  for (let page = 1; page <= MAIN_COMMIT_PAGES; page++) {
    const commits = api(`commits?sha=main&per_page=${MAIN_COMMIT_PAGE}&page=${page}`)
    for (const { sha } of commits) {
      if (!SHA.test(sha) || sha === tagged) return
      yield sha
    }
    if (commits.length < MAIN_COMMIT_PAGE) return
  }
}

export function committedVersion(api, sha) {
  const file = api(`contents/Cargo.toml?ref=${sha}`)
  const contents = Buffer.from(file.content, file.encoding === "base64" ? "base64" : "utf8").toString("utf8")
  const section = /^\[workspace\.package\]\s*$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(contents)?.[1] ?? ""
  const version = /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1]
  if (!version) throw new ReleaseGateError("Could not read the committed CLI workspace version")
  return canonicalSemver(version)
}

/** Return { sha, outcome, reason, tag, version } for the newest green CLI change on main. */
export function selectCliAlpha({ api = github, event = "workflow_dispatch", now = Date.now() } = {}) {
  if (api(`actions/workflows/${RELEASE_WORKFLOW}/runs?per_page=30`).workflow_runs.some((run) => run.status !== "completed")) {
    return { outcome: DEFERRED, reason: "a CLI release is already running" }
  }
  const tags = cliTags(api)
  const latest = tags.at(-1)
  const published = latest ? peel(api, latest.object) : null
  // Tag creation and dispatch are separate writes. Retry the same immutable
  // alpha after a failed dispatch/build instead of treating its tag as published.
  if (published && ALPHA.test(latest.version)) {
    const release = api(`releases/tags/${latest.tag}`, { missingOk: true })
    // A tag whose source keeps failing release validation would otherwise be resumed forever and
    // block every later alpha (cli-v0.7.27-alpha.2), so a stale one is left behind.
    const stale = published.taggedAt && now - published.taggedAt >= MAX_ALPHA_RESUME_MS
    if ((!release || release.draft) && stale) {
      console.log(`Not resuming ${latest.tag}: tagged ${new Date(published.taggedAt).toISOString()} and still unpublished`)
    } else if (!release || release.draft) {
      if (!["ahead", "identical"].includes(api(`compare/${published.sha}...main`).status)) {
        throw new ReleaseGateError(`${latest.tag} is not on main`)
      }
      try {
        requireWorkflowJobs(published.sha, CI_WORKFLOW, REQUIRED_JOBS.cli, "cli", "Main CI", api)
        requireWorkflowJobs(published.sha, CLI_CHANGE_WORKFLOW, CLI_UPDATE_JOBS, "CLI update", "CLI update qualification", api)
      } catch (error) {
        if (!(error instanceof ReleaseGateError)) throw error
        return { sha: published.sha, outcome: error.outcome, reason: error.message }
      }
      return { sha: published.sha, outcome: RELEASE, reason: `resuming unpublished ${latest.tag}`, tag: latest.tag, version: latest.version }
    }
  }
  const ci = latestMainPushRuns(api, CI_WORKFLOW)
  const changes = latestMainPushRuns(api, CLI_CHANGE_WORKFLOW)

  let running = null, candidate = null
  // Every commit since the last tag is a candidate, however many landed on top of it: a fixed
  // window lost the only green change under three stacked pushes (56 commits, December 2026).
  for (const sha of mainCommitsSince(api, published?.sha)) {
    const change = changes.get(sha)
    if (!change) continue
    const build = ci.get(sha)
    if (change.status !== "completed" || build?.status !== "completed") { running ??= sha; continue }
    try {
      requireWorkflowJobs(sha, CI_WORKFLOW, REQUIRED_JOBS.cli, "cli", "Main CI", api)
      requireWorkflowJobs(sha, CLI_CHANGE_WORKFLOW, CLI_UPDATE_JOBS, "CLI update", "CLI update qualification", api)
      candidate = sha
      break
    } catch (error) {
      if (!(error instanceof ReleaseGateError)) throw error
      console.log(`Not green: ${sha.slice(0, 9)} (${error.message})`)
    }
  }

  // A newer pending change must not starve a qualified candidate. Later
  // completions and the sweep pick it up after the normal release interval.
  if (!candidate) {
    return running
      ? { sha: running, outcome: DEFERRED, reason: `CLI change ${running.slice(0, 9)} is still in CI` }
      : { sha: published?.sha, outcome: CURRENT, reason: `no green CLI change on main since ${latest?.tag ?? "the last release"}` }
  }
  if (published && api(`compare/${published.sha}...${candidate}`).status !== "ahead") {
    return { sha: candidate, outcome: CURRENT, reason: `${latest.tag} already includes this commit` }
  }
  if (event !== "workflow_dispatch" && published?.taggedAt && now - published.taggedAt < MIN_ALPHA_INTERVAL_MS) {
    return { sha: candidate, outcome: DEFERRED, reason: `${latest.tag} was tagged at ${new Date(published.taggedAt).toISOString()}, under 3 hours ago` }
  }
  const version = nextAlphaVersion(tags.map((entry) => entry.version), committedVersion(api, candidate))
  return { sha: candidate, outcome: RELEASE, reason: "newest green CLI change on main", tag: `cli-v${version}`, version }
}

/** Create the immutable alpha tag on the selected commit and start CLI Release for it. */
export function publishCliAlpha({ api = github, sha, tag, version }) {
  if (!SHA.test(sha || "") || !ALPHA.test(version || "") || tag !== `cli-v${version}`) {
    throw new ReleaseGateError("Publishing needs the selected commit and its alpha tag")
  }
  const existing = api(`git/ref/tags/${tag}`, { missingOk: true })
  if (existing) {
    if (peel(api, existing.object).sha !== sha) throw new ReleaseGateError(`${tag} already exists on another commit`)
  } else {
    const object = api("git/tags", { method: "POST", body: { tag, message: `CLI ${version} (automated alpha)`, object: sha, type: "commit" } })
    try {
      api("git/refs", { method: "POST", body: { ref: `refs/tags/${tag}`, sha: object.sha } })
    } catch (error) {
      // The tag was absent a moment ago, so a refusal here is the creation ruleset.
      if (/HTTP 40[13]|HTTP 422|rule/i.test(String(error?.stderr ?? error?.message))) {
        throw new ReleaseGateError(`GitHub Actions could not create ${tag}; exclude refs/tags/cli-v*-alpha.* from the "Release tags: admin creation" ruleset (keep release tags immutable)`)
      }
      throw error
    }
  }
  api(`actions/workflows/${RELEASE_WORKFLOW}/dispatches`, { method: "POST", body: { ref: "main", inputs: { tag } } })
}

function output(values) {
  if (!process.env.GITHUB_OUTPUT) return
  for (const [key, value] of Object.entries(values)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${String(value ?? "").replace(/[\r\n]/g, " ")}\n`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mode = process.argv[2]
  try {
    if (mode === "select") {
      const event = process.env.GITHUB_EVENT_NAME || "workflow_dispatch"
      const result = selectCliAlpha({ event })
      console.log(`CLI alpha (${event}): ${result.outcome}: ${result.reason}${result.sha ? ` (${result.sha})` : ""}`)
      output({ sha: result.sha, tag: result.tag, version: result.version, outcome: result.outcome,
        reason: result.reason, should_release: result.outcome === RELEASE })
    } else if (mode === "publish") {
      publishCliAlpha({ sha: process.env.SHA, tag: process.env.TAG, version: process.env.VERSION })
      console.log(`Tagged ${process.env.TAG} at ${process.env.SHA} and started CLI Release`)
    } else {
      throw new Error("Usage: cli-alpha-gate.mjs <select|publish>")
    }
  } catch (error) {
    const blocked = error instanceof ReleaseGateError
    output({ outcome: blocked ? error.outcome : "failed", reason: blocked ? error.message : "CLI alpha gate failed; inspect the log", should_release: false })
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
