#!/usr/bin/env bun
// bun run check — validate this worktree's Apple changes without wasting builds.
//
// - Plans only the checks the changed files can affect (package closure, app inputs).
// - Reuses a pass for identical inputs: local receipts, or the CI lane marker.
// - Runs heavy checks one at a time per machine (a shared lock, taken in arrival order;
//   see lock.ts). A run snapshots the worktree when it starts, so agents editing the same
//   worktree share one build.
// - When this Mac is busy and a remote Mac is configured and idle, ships the snapshot
//   there and builds it in a warm workspace.
// - `--lock -- <command>` runs any other heavy command (simulator tests, xcodebuild) in
//   the same line: it waits its turn, holds the lock while the command runs, and frees it
//   when the command ends or this process is stopped.
//
// Usage: bun run check [--only package:InlineKit,app:macos] [--where auto|local|remote]
//                      [--filter <swift test filter>] [--dry-run] [--force]
//        bun run check --lock -- <command>
import { mkdirSync, existsSync, readFileSync, writeFileSync, rmSync, appendFileSync, copyFileSync } from "node:fs"
import { homedir, cpus, loadavg, tmpdir } from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"
import { digestTreeLines, findAppleMarker } from "../ci/validation-gates.mjs"
import { planChecks, hostAvailable, type Check, type HostLoad } from "./plan"
import { heavyLock, describeWait, type Owner } from "./lock"
import { allGone, processTree, signalAll } from "./stop"

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(`--${name}`)
const option = (name: string) => {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}
// An unknown flag (or --help) prints the usage instead of starting a full run: `--help` once
// built every affected package and app for 22 minutes.
const usage = "Usage: bun run check [--only package:InlineKit,app:macos] [--where auto|local|remote] [--filter <swift test filter>] [--dry-run] [--force]\n       bun run check --lock -- <command>"
// `--lock -- <command>`: everything after it is the command (`bun run` keeps the `--`).
const lockCommand = args[0] === "--lock" ? args.slice(args[1] === "--" ? 2 : 1) : undefined
if (lockCommand?.length === 0) {
  console.error(`--lock needs a command\n${usage}`)
  process.exit(2)
}
const valued = new Set(["--where", "--filter", "--only"])
const known = new Set([...valued, "--dry-run", "--force"])
for (let index = 0; !lockCommand && index < args.length; index++) {
  if (known.has(args[index])) {
    if (valued.has(args[index])) index++
    continue
  }
  const help = args[index] === "--help" || args[index] === "-h"
  console[help ? "log" : "error"](help ? usage : `Unknown argument ${args[index]}\n${usage}`)
  process.exit(help ? 0 : 2)
}
const where = (option("where") ?? "auto") as "auto" | "local" | "remote"
const filter = option("filter")
const only = option("only")?.split(",").filter(Boolean)
const dryRun = flag("dry-run")
const force = flag("force")

const state = path.join(homedir(), ".cache", "inline-check")
const receipts = path.join(state, "receipts")
const logs = path.join(state, "logs")
mkdirSync(receipts, { recursive: true })
mkdirSync(logs, { recursive: true })
const lock = heavyLock(state)

interface Config { remote?: string; remoteRoot?: string }
const config: Config = (() => {
  const file = path.join(homedir(), ".config", "inline-check", "config.json")
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}
})()
const remoteHost = process.env.INLINE_CHECK_REMOTE ?? config.remote
const remoteRoot = config.remoteRoot ?? "inline-check"

function sh(cmd: string[], opts: { cwd?: string; env?: Record<string, string>; allowFail?: boolean } = {}) {
  const result = Bun.spawnSync(cmd, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdout: "pipe", stderr: "pipe" })
  if (result.exitCode !== 0 && !opts.allowFail) throw new Error(`${cmd.join(" ")} failed: ${result.stderr.toString().trim()}`)
  return result.exitCode === 0 ? result.stdout.toString() : ""
}

const root = sh(["git", "rev-parse", "--show-toplevel"]).trim()
const git = (...cmd: string[]) => sh(["git", ...cmd], { cwd: root })

/** Exact tree of the worktree right now (tracked + untracked, honoring .gitignore), without touching the real index. */
function snapshot() {
  const index = path.join(tmpdir(), `inline-check-index-${process.pid}`)
  const realIndex = git("rev-parse", "--path-format=absolute", "--git-path", "index").trim()
  if (existsSync(realIndex)) copyFileSync(realIndex, index)
  const env = { GIT_INDEX_FILE: index }
  sh(["git", "add", "-A"], { cwd: root, env })
  const tree = sh(["git", "write-tree"], { cwd: root, env }).trim()
  rmSync(index, { force: true })
  const entries = git("ls-tree", "-r", "--full-tree", tree).split("\n").filter(Boolean)
  const base = git("merge-base", "HEAD", "origin/main").trim()
  const changed = git("diff", "--name-only", "--no-renames", base, tree).split("\n").filter(Boolean)
  return { tree, entries, changed }
}

const readManifest = (snapshotEntries: string[]) => (name: string) => {
  const line = snapshotEntries.find((entry) => entry.endsWith(`\tapple/${name}/Package.swift`))
  return line ? git("cat-file", "blob", line.split(/\s+/)[2]) : undefined
}

function plan(snap: ReturnType<typeof snapshot>) {
  return planChecks({ entries: snap.entries, changed: snap.changed, readManifest: readManifest(snap.entries), hashFiles: digestTreeLines, only })
}

const receiptFile = (check: Check) => path.join(receipts, `${check.id.replace(":", "-")}${filter ? `-filter-${createHash("sha1").update(filter).digest("hex").slice(0, 8)}` : ""}@${check.hash}.json`)

async function passedBefore(check: Check): Promise<string | undefined> {
  if (force) return undefined
  const file = receiptFile(check)
  if (existsSync(file)) {
    const receipt = JSON.parse(readFileSync(file, "utf8"))
    if (receipt.ok) return `passed ${receipt.finishedAt} on ${receipt.host}`
  }
  // An app check's inputs equal its CI lane's inputs, so a CI marker proves it too.
  if (check.ciLane && !filter) {
    const marker = await findAppleMarker({
      api: async (endpoint: string) => JSON.parse(sh(["gh", "api", endpoint])),
      repository: "inline-chat/inline",
      repositoryId: 853402951,
      lane: check.ciLane,
      hash: check.hash,
      modes: ["full", "debug"],
    }).catch(() => "")
    if (marker) return `CI marker ${marker}`
  }
  return undefined
}

function localLoad(): HostLoad {
  const busyBuild = sh(["pgrep", "-x", "xcodebuild"], { allowFail: true }).trim() !== ""
  return { load1: loadavg()[0], cores: cpus().length, busyBuild }
}

function remoteLoad(): HostLoad | undefined {
  if (!remoteHost) return undefined
  const out = sh(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=3", remoteHost,
    `sysctl -n hw.ncpu; sysctl -n vm.loadavg; (pgrep -x xcodebuild >/dev/null || test -d ${remoteRoot}/heavy.lock) && echo busy || echo idle`], { allowFail: true }).trim().split("\n")
  if (out.length < 3) return undefined
  return { cores: Number(out[0]), load1: Number(out[1].replace(/[{}]/g, "").trim().split(/\s+/)[0]), busyBuild: out[2] === "busy" }
}

// --- cleanup however this process ends: done, Ctrl-C, kill or hangup ---
const atExit: (() => void)[] = []
// The command a check or a `--lock` run has started. A signal goes to it and to everything
// it started (see stop.ts); this process exits, which frees the lock, only once they are gone.
let building: number | undefined
let stopping: number[] | undefined
let stopped: Promise<void> | undefined
function onSignal(signal: NodeJS.Signals, number: number) {
  if (building === undefined) process.exit(128 + number)
  // The list only grows: after a parent dies, its children can no longer be found through it.
  stopping ??= processTree([building])
  signalAll(stopping, signal)
  if (stopped) return
  stopped = allGone(stopping, signal)
  void stopped.then(() => process.exit(128 + number))
}
let guarded = false
function guardExit(undo: () => void) {
  atExit.push(undo)
  if (guarded) return
  guarded = true
  process.on("exit", () => { for (const step of atExit.splice(0).reverse()) step() })
  for (const [signal, number] of [["SIGHUP", 1], ["SIGINT", 2], ["SIGTERM", 15]] as const) process.on(signal, () => onSignal(signal, number))
}

// --- .running bookkeeping (AGENTS.md) ---
const runningFile = path.join(root, ".running")
function running(line: string) {
  appendFileSync(runningFile, `${line}\n`)
  return () => {
    if (!existsSync(runningFile)) return
    writeFileSync(runningFile, readFileSync(runningFile, "utf8").split("\n").filter((entry) => entry !== line).join("\n"))
  }
}

function commandFor(check: Check, place: { derivedData: string; reports: string }) {
  if (check.kind === "lint") return { cmd: "bash scripts/apple/run-ci-checks.sh --lint-only", env: {} }
  if (check.kind === "package") {
    // As on CI: only the versions in Package.resolved. A plain build resolves a stale file again on its
    // own, rewrites it with newer versions and downloads them while it holds the build line.
    const pinned = "--disable-automatic-resolution"
    const test = `xcrun swift test --skip-build ${pinned} --no-parallel${filter ? ` --filter '${filter.replaceAll("'", "")}'` : ""}`
    return { cmd: `cd apple/${check.target} && xcrun swift build --build-tests ${pinned} && ${test}`, env: {} }
  }
  return {
    cmd: `bash scripts/apple/build-ci-app.sh ${check.target}`,
    env: { APPLE_CI_CONFIGURATIONS: "Debug", APPLE_CI_DERIVED_DATA: place.derivedData, APPLE_CI_REPORT_DIR: place.reports, RUNNER_TEMP: place.reports },
  }
}

async function stream(cmd: string[], logFile: string, env: Record<string, string> = {}, cwd = root) {
  const proc = Bun.spawn(cmd, { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
  building = proc.pid
  const out = Bun.file(logFile).writer()
  const pump = async (stream: ReadableStream<Uint8Array>) => { for await (const chunk of stream) out.write(chunk) }
  await Promise.all([pump(proc.stdout), pump(proc.stderr)])
  const code = await proc.exited
  await out.end()
  // Stopped by a signal: the handler exits once the build is gone. Don't return, or the
  // run would record a failure and start its next check meanwhile.
  if (stopped) await new Promise(() => {})
  building = undefined
  return code
}

function tail(file: string, lines = 25) {
  return readFileSync(file, "utf8").split("\n").filter((line) => /error|failed|✘|FAIL/i.test(line)).slice(-lines).join("\n")
}

async function runLocal(check: Check, tree: string) {
  const worktreeKey = createHash("sha1").update(root).digest("hex").slice(0, 8)
  const place = { derivedData: path.join(state, "derived-data", `${worktreeKey}-${check.target}`), reports: path.join(logs, `${check.id.replace(":", "-")}-${check.hash}`) }
  mkdirSync(place.reports, { recursive: true })
  // Tells poo which checkout this DerivedData belongs to, so it is cleaned once that worktree is gone.
  mkdirSync(place.derivedData, { recursive: true })
  writeFileSync(path.join(place.derivedData, ".poo.json"), JSON.stringify({ owner: root, kind: "xcode-derived-data", rebuild: "bun run check" }))
  const { cmd, env } = commandFor(check, place)
  const logFile = path.join(place.reports, "check.log")
  const code = await stream(["bash", "-lc", cmd], logFile, env)
  return { ok: code === 0, host: "local", logFile, tree }
}

async function runRemote(check: Check, tree: string) {
  const host = remoteHost!
  const ssh = (cmd: string, allowFail = false) => sh(["ssh", "-o", "BatchMode=yes", host, cmd], { allowFail })
  // One-time setup: a bare mirror (seeded from GitHub) and a warm workspace.
  ssh(`mkdir -p ${remoteRoot} && (test -d ${remoteRoot}/repo.git || git clone -q --bare https://github.com/inline-chat/inline.git ${remoteRoot}/repo.git) && (test -d ${remoteRoot}/ws || git clone -q ${remoteRoot}/repo.git ${remoteRoot}/ws) && git -C ${remoteRoot}/repo.git fetch -q https://github.com/inline-chat/inline.git main:refs/heads/github-main`)
  const commit = sh(["git", "commit-tree", tree, "-p", "HEAD", "-m", "inline-check snapshot"], { cwd: root }).trim()
  const ref = `refs/heads/check/${commit.slice(0, 12)}`
  sh(["git", "push", "-q", "--no-verify", `${host}:${remoteRoot}/repo.git`, `${commit}:${ref}`], { cwd: root })
  const place = { derivedData: `$HOME/${remoteRoot}/derived-data-${check.target}`, reports: `$HOME/${remoteRoot}/reports/${check.id.replace(":", "-")}` }
  const { cmd, env } = commandFor(check, place)
  const exports = Object.entries(env).map(([key, value]) => `export ${key}="${value}";`).join(" ")
  const logFile = path.join(logs, `${check.id.replace(":", "-")}-${check.hash}-remote.log`)
  if (ssh(`mkdir ${remoteRoot}/heavy.lock 2>/dev/null && echo ok`, true).trim() !== "ok") return { ok: false, host, logFile, tree, busy: true }
  try {
    const script = `set -e; cd ${remoteRoot}/ws && git fetch -q origin ${ref} && git checkout -qf FETCH_HEAD && git clean -fdq && mkdir -p ${place.reports} && ${exports} ${cmd}`
    const code = await stream(["ssh", "-o", "BatchMode=yes", host, `bash -lc '${script.replaceAll("'", "'\\''")}'`], logFile)
    return { ok: code === 0, host, logFile, tree }
  } finally {
    ssh(`rmdir ${remoteRoot}/heavy.lock; git -C ${remoteRoot}/repo.git update-ref -d ${ref}`, true)
  }
}

function record(check: Check, result: { ok: boolean; host: string; logFile: string; tree: string }, startedAt: Date) {
  const receipt = { id: check.id, hash: check.hash, ok: result.ok, host: result.host, tree: result.tree, worktree: root, filter, startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(), seconds: Math.round((Date.now() - startedAt.getTime()) / 1000), log: result.logFile }
  writeFileSync(receiptFile(check), JSON.stringify(receipt, null, 2))
  appendFileSync(path.join(state, "history.jsonl"), `${JSON.stringify(receipt)}\n`)
  return receipt
}

async function main() {
  let snap = snapshot()
  let checks = plan(snap)
  if (checks.length === 0) {
    console.log(only ? `No Apple check matches ${only.join(",")}.` : "No Apple inputs changed against origin/main; nothing to check.")
    return
  }
  const todo: Check[] = []
  for (const check of checks) {
    const prior = await passedBefore(check)
    if (prior) console.log(`✓ ${check.id} already validated (${prior})`)
    else todo.push(check)
  }
  if (dryRun) {
    for (const check of todo) console.log(`• ${check.id} would run (${check.hash})`)
    return
  }
  let failed = false

  for (const check of todo.filter((check) => !check.heavy)) {
    const started = new Date()
    const result = await runLocal(check, snap.tree)
    const receipt = record(check, result, started)
    console.log(`${receipt.ok ? "✓" : "✘"} ${check.id} ${receipt.seconds}s${receipt.ok ? "" : `\n${tail(result.logFile)}\n  log: ${result.logFile}`}`)
    failed ||= !receipt.ok
  }

  const heavy = todo.filter((check) => check.heavy)
  if (heavy.length === 0) process.exit(failed ? 1 : 0)

  // Pick a machine: this one when free, else an idle remote, else wait our turn here.
  let place: "local" | "remote" = "local"
  const local = localLoad()
  const me: Owner = { pid: process.pid, worktree: root, ids: heavy.map((check) => check.id), hashes: Object.fromEntries(heavy.map((check) => [check.id, check.hash])) }
  // Get in line before the first try, so a check never takes a turn from one that came earlier.
  const ticket = where === "remote" ? undefined : lock.join(me)
  if (ticket) guardExit(() => { lock.leave(ticket); lock.release(process.pid) })
  const first = ticket ? lock.attempt(ticket, me) : undefined
  const holder = first && !first.acquired ? first.holder : undefined
  // When the build holding this Mac already covers one of our checks with the same
  // inputs, wait for its result instead of building the same thing on the remote.
  const sameInFlight = !!holder && heavy.some((check) => holder.hashes?.[check.id] === check.hash)
  if (!first?.acquired && where !== "local" && !sameInFlight) {
    const remote = remoteLoad()
    if (remote && hostAvailable(remote, 0.4)) place = "remote"
  }
  if (where === "remote") {
    if (!remoteHost) throw new Error("no remote configured: set INLINE_CHECK_REMOTE or ~/.config/inline-check/config.json {\"remote\": \"user@host\"}")
    place = "remote"
  }
  if (place === "local") {
    if (!first?.acquired) {
      await lock.waitTurn(ticket!, me, (wait) => console.log(describeWait(wait)))
    } else if (local.busyBuild) {
      console.log("… another xcodebuild is running on this Mac; starting anyway under the check lock")
    }
    // The worktree may have moved while we waited, and another agent may already have
    // validated it: re-snapshot and re-plan before building.
    snap = snapshot()
    const ids = new Set(heavy.map((check) => check.id))
    checks = plan(snap).filter((check) => ids.has(check.id))
  } else {
    if (ticket) lock.leave(ticket)
    checks = heavy
  }

  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ")
  const clearRunning = running(`${stamp} inline-check(${process.pid}): ${checks.map((check) => check.id).join(" ")} for ${path.basename(root)} on ${place === "local" ? "this Mac" : remoteHost}`)
  const cleanup = () => { clearRunning(); lock.release(process.pid) }
  guardExit(cleanup)
  try {
    for (const check of checks) {
      const prior = await passedBefore(check)
      if (prior) {
        console.log(`✓ ${check.id} already validated (${prior})`)
        continue
      }
      const started = new Date()
      console.log(`▶ ${check.id} on ${place === "local" ? "this Mac" : remoteHost}`)
      const result = place === "local" ? await runLocal(check, snap.tree) : await runRemote(check, snap.tree)
      if ("busy" in result && result.busy) {
        console.log(`… ${remoteHost} became busy; run again with --where local`)
        failed = true
        break
      }
      const receipt = record(check, result, started)
      console.log(`${receipt.ok ? "✓" : "✘"} ${check.id} ${receipt.seconds}s${receipt.ok ? "" : `\n${tail(result.logFile)}\n  log: ${result.logFile}`}`)
      failed ||= !receipt.ok
    }
  } finally {
    cleanup()
  }
  process.exit(failed ? 1 : 0)
}

/** `--lock -- <command>`: waits its turn in the heavy line, runs the command, frees the lock. */
async function runLocked(command: string[]) {
  const me: Owner = { pid: process.pid, worktree: root, command: command.join(" ") }
  const ticket = lock.join(me)
  guardExit(() => { lock.leave(ticket); lock.release(process.pid) })
  await lock.waitTurn(ticket, me, (wait) => console.error(describeWait(wait)))
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ")
  guardExit(running(`${stamp} inline-check --lock(${process.pid}): ${me.command} for ${path.basename(root)} on this Mac`))
  let child: ReturnType<typeof Bun.spawn>
  try {
    child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] })
  } catch (error) {
    console.error(`${command[0]}: ${(error as Error).message}`)
    process.exit(127)
  }
  // Stopping this process stops the command first; the lock is freed once it has ended.
  building = child.pid
  const code = await child.exited
  if (stopped) await stopped
  process.exit(code)
}

if (lockCommand) await runLocked(lockCommand)
else await main()
