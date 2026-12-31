// iOS simulator tools: one dedicated simulator, the Inline Debug build, screenshots, app logs, and
// the VerifyDriver UI step runner (apple/VerifyDriver).
import { spawn, spawnSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { repoRoot, verifyHome } from "./stack.ts"

export const simName = process.env.VERIFY_SIM_NAME ?? "Inline Verify"
export const appBundleId = "chat.inline.InlineIOS.debug"
const buildDir = join(repoRoot, "build", "verify")
const appDerivedData = join(buildDir, "AppDD")
const driverDerivedData = join(buildDir, "DriverDD")
const runningFile = join(repoRoot, ".running")

const run = (cmd: string, args: string[], opts: { log?: string; cwd?: string; env?: Record<string, string> } = {}) => {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd ?? repoRoot, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...opts.env },
  })
  const out = (r.stdout ?? "") + (r.stderr ?? "")
  if (opts.log) writeFileSync(opts.log, out)
  return { ok: r.status === 0, out }
}
const must = (cmd: string, args: string[], opts: Parameters<typeof run>[2] = {}) => {
  const r = run(cmd, args, opts)
  if (!r.ok) throw new Error(`${cmd} ${args.join(" ")} failed:\n${r.out.slice(-3000)}`)
  return r.out
}

/** Logs a heavy run in .running (AGENTS.md) for its duration. */
const withRunning = <T>(what: string, fn: () => T): T => {
  const line = `${new Date().toISOString()} claude(verify): ${what}`
  if (existsSync(runningFile)) appendFileSync(runningFile, line + "\n")
  try {
    return fn()
  } finally {
    if (existsSync(runningFile)) {
      writeFileSync(runningFile, readFileSync(runningFile, "utf8").split("\n").filter((l) => l !== line).join("\n"))
    }
  }
}

type SimDevice = { udid: string; name: string; state: string; isAvailable: boolean }
const devices = (): SimDevice[] =>
  Object.values(JSON.parse(must("xcrun", ["simctl", "list", "devices", "-j"])).devices as Record<string, SimDevice[]>).flat()

/** The dedicated simulator's UDID, created if missing (iPhone 18 Pro on the newest iOS runtime). */
export const ensureSim = (): string => {
  const existing = devices().find((d) => d.name === simName && d.isAvailable)
  if (existing) return existing.udid
  const runtimes = JSON.parse(must("xcrun", ["simctl", "list", "runtimes", "-j"])).runtimes
    .filter((r: { platform: string; isAvailable: boolean }) => r.platform === "iOS" && r.isAvailable)
  const runtime = process.env.VERIFY_SIM_RUNTIME ?? runtimes.at(-1)?.identifier
  if (!runtime) throw new Error("no iOS simulator runtime installed")
  return must("xcrun", ["simctl", "create", simName, "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", runtime]).trim()
}

export const boot = (udid: string) => {
  const state = devices().find((d) => d.udid === udid)?.state
  if (state !== "Booted") must("xcrun", ["simctl", "boot", udid])
  must("xcrun", ["simctl", "bootstatus", udid, "-b"])
  return udid
}

export const iosVersion = (udid: string) => {
  const dev = Object.entries(JSON.parse(must("xcrun", ["simctl", "list", "devices", "-j"])).devices as Record<string, SimDevice[]>)
    .find(([, list]) => list.some((d) => d.udid === udid))
  return dev?.[0].match(/iOS-(\d+)-(\d+)/)?.slice(1).join(".") ?? ""
}

/** Builds Inline Debug for the simulator into build/verify/AppDD. Returns the .app path. */
export const buildApp = (udid: string, log = join(buildDir, "app-build.log")) => {
  mkdirSync(buildDir, { recursive: true })
  withRunning(`xcodebuild Inline (iOS) Debug for simulator ${udid}`, () => must("xcodebuild", [
    "-project", "apple/Inline.xcodeproj", "-scheme", "Inline (iOS)", "-configuration", "Debug",
    "-destination", `platform=iOS Simulator,id=${udid}`, "-derivedDataPath", appDerivedData, "build",
  ], { log }))
  return appPath()
}

export const appPath = () => join(appDerivedData, "Build/Products/Debug-iphonesimulator/InlineIOS.app")

export const install = (udid: string, app = appPath()) => {
  if (!existsSync(app)) throw new Error(`no app at ${app}; run: bun run verify sim build`)
  must("xcrun", ["simctl", "install", udid, app])
}

/** Grants notifications without the system prompt (privacy permission for the app). */
export const launch = (udid: string, args: string[] = []) =>
  must("xcrun", ["simctl", "launch", "--terminate-running-process", udid, appBundleId, ...args])

export const terminate = (udid: string) => run("xcrun", ["simctl", "terminate", udid, appBundleId])

export const screenshot = (udid: string, file: string) => {
  must("xcrun", ["simctl", "io", udid, "screenshot", "--type=png", file])
  return file
}

/** Unified log lines from the app and its extensions since `since` (e.g. "2m"). */
export const logs = (udid: string, since = "5m", predicate = 'subsystem BEGINSWITH "chat.inline"') =>
  run("xcrun", ["simctl", "spawn", udid, "log", "show", "--style", "compact", "--last", since, "--predicate", predicate]).out

// ---------------------------------------------------------------------------------------------
// VerifyDriver: a UI test runner that executes JSON steps against any app on the simulator
// (taps, typing, waits, SpringBoard banners and alerts, screenshots). apple/VerifyDriver.

const driverProject = join(repoRoot, "apple", "VerifyDriver")

export const buildDriver = (udid: string) => {
  must("xcodegen", ["generate", "--quiet"], { cwd: driverProject })
  withRunning("xcodebuild build-for-testing VerifyDriver", () => must("xcodebuild", [
    "-project", join(driverProject, "VerifyDriver.xcodeproj"), "-scheme", "VerifyDriver",
    "-destination", `platform=iOS Simulator,id=${udid}`, "-derivedDataPath", driverDerivedData,
    "CODE_SIGNING_ALLOWED=NO", "build-for-testing",
  ], { log: join(buildDir, "driver-build.log") }))
}

/** The driver's own app; launched with `share <items…>` it opens the share sheet (ShareSheet.swift). */
export const driverHostBundleId = "chat.inline.verify.DriverHost"

export const installDriverHost = (udid: string) =>
  install(udid, join(driverDerivedData, "Build/Products/Debug-iphonesimulator/VerifyDriverHost.app"))

export type DriverStep =
  | { if: string; then?: DriverStep[]; else?: DriverStep[]; timeout?: number; in?: "springboard" }
  | { launch: string; args?: string[] }
  | { activate: string }
  | { tap: string; exact?: true; timeout?: number; index?: number; in?: "springboard" }
  | { press: string; offset?: [number, number]; duration?: number; timeout?: number; index?: number; in?: "springboard" }
  | { at: [x: number, y: number]; duration?: number; to?: [x: number, y: number]; in?: "springboard" }
  | { swipe: string; direction?: "left" | "right" | "up" | "down"; timeout?: number; in?: "springboard" }
  | { tapIfPresent: string; timeout?: number; in?: "springboard" }
  | { type: string; into?: string; in?: "springboard" }
  | { clear: true | string }
  | { typeFile: string; into?: string; timeout?: number }
  | { wait: string; timeout?: number; in?: "springboard" }
  | { waitGone: string; timeout?: number; in?: "springboard" }
  | { assertNo: string; in?: "springboard" }
  | { shot: string }
  | { sleep: number }
  | { home: true }
  | { appState: "foreground" | "background" | "notRunning" }
  | { tree: string }

export type DriverResult = { ok: boolean; log: string; dir: string; shots: string[]; failure?: string }

const prepareDrive = (udid: string, steps: DriverStep[], outDirIn: string, app?: string) => {
  // The runner reads host paths as given: they must be absolute.
  const outDir = resolve(outDirIn)
  // A busy Mac: VERIFY_PATIENCE=4 waits four times as long for things to appear. It changes no sleep.
  const patience = Number(process.env.VERIFY_PATIENCE ?? 1)
  const patient = (list: DriverStep[]): DriverStep[] => list.map((step) => ({
    ...step,
    ..."timeout" in step && step.timeout ? { timeout: step.timeout * patience } : {},
    ..."if" in step ? { then: patient(step.then ?? []), else: patient(step.else ?? []) } : {},
  }))
  mkdirSync(outDir, { recursive: true })
  const stepsFile = join(outDir, "steps.json")
  writeFileSync(stepsFile, JSON.stringify({ app: app ?? appBundleId, outDir, steps: patient(steps) }, null, 2))
  const xctestrun = run("bash", ["-c", `ls ${driverDerivedData}/Build/Products/*.xctestrun | head -1`]).out.trim()
  if (!xctestrun) throw new Error("VerifyDriver is not built; run: bun run verify sim build-driver")
  const args = [
    "test-without-building", "-xctestrun", xctestrun, "-destination", `platform=iOS Simulator,id=${udid}`,
    "-only-testing:VerifyDriverUITests/StepRunner/testSteps",
  ]
  return { outDir, args, env: { TEST_RUNNER_VERIFY_STEPS: stepsFile } }
}

const driveResult = (outDir: string, exitedOk: boolean): DriverResult => {
  const resultFile = join(outDir, "result.json")
  const result = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, "utf8")) : { ok: false, failure: "driver wrote no result" }
  return { ok: exitedOk && result.ok, log: join(outDir, "driver.log"), dir: outDir, shots: result.shots ?? [], failure: result.failure }
}

/** Runs steps in the simulator; screenshots and the accessibility tree dumps land in `outDir`. */
export const drive = (udid: string, steps: DriverStep[], outDirIn: string, opts: { app?: string } = {}): DriverResult => {
  const { outDir, args, env } = prepareDrive(udid, steps, outDirIn, opts.app)
  const r = withRunning(`VerifyDriver steps on ${udid}`, () => run("xcodebuild", args, { log: join(outDir, "driver.log"), env }))
  return driveResult(outDir, r.ok)
}

/**
 * Starts the steps in the background, for steps that wait on something the host does next (a push
 * that must arrive while the driver watches). `reached(n)` resolves once step #n has passed;
 * `done` resolves with the result.
 */
export const driveInBackground = (udid: string, steps: DriverStep[], outDirIn: string, opts: { app?: string } = {}) => {
  const { outDir, args, env } = prepareDrive(udid, steps, outDirIn, opts.app)
  const progress = join(outDir, "progress.log")
  writeFileSync(progress, "")
  const child = spawn("xcodebuild", args, { cwd: repoRoot, env: { ...process.env, ...env } })
  let out = ""
  child.stdout.on("data", (d) => { out += d })
  child.stderr.on("data", (d) => { out += d })
  const done = new Promise<DriverResult>((resolveDone) => child.on("close", (code) => {
    writeFileSync(join(outDir, "driver.log"), out)
    resolveDone(driveResult(outDir, code === 0))
  }))
  let exited = false
  done.then(() => { exited = true })
  const reached = async (step: number, timeoutMs = 120_000) => {
    const deadline = Date.now() + timeoutMs
    const marker = new RegExp(`^ok +#${step} `, "m")
    while (Date.now() < deadline) {
      const text = readFileSync(progress, "utf8")
      if (marker.test(text)) return
      if (exited || /^FAIL /m.test(text)) throw new Error(`driver stopped before step #${step}: ${text.trim().split("\n").at(-1)}`)
      await Bun.sleep(200)
    }
    throw new Error(`driver did not reach step #${step} in ${timeoutMs} ms`)
  }
  return { reached, done, outDir }
}

// ---------------------------------------------------------------------------------------------

export const simCommand = async (args: string[]) => {
  const [sub = "help", ...rest] = args
  const udid = () => boot(ensureSim())
  switch (sub) {
    case "up": {
      const id = udid()
      console.log(`${simName}: ${id} (iOS ${iosVersion(id)}) booted`)
      break
    }
    case "build": {
      const id = udid()
      console.log(`built ${buildApp(id)}`)
      break
    }
    case "build-driver":
      buildDriver(udid())
      console.log("VerifyDriver built")
      break
    case "install": {
      const id = udid()
      install(id)
      console.log(`installed ${appBundleId} on ${id}`)
      break
    }
    case "launch":
      console.log(launch(udid(), rest))
      break
    case "shot": {
      const file = rest[0] ?? join(verifyHome, `sim-${Date.now()}.png`)
      console.log(screenshot(udid(), file))
      break
    }
    case "logs":
      console.log(logs(udid(), rest[0] ?? "5m"))
      break
    case "drive": {
      const steps = JSON.parse(readFileSync(rest[0]!, "utf8"))
      const result = drive(udid(), Array.isArray(steps) ? steps : steps.steps, rest[1] ?? join(verifyHome, `drive-${Date.now()}`))
      console.log(JSON.stringify(result, null, 2))
      process.exitCode = result.ok ? 0 : 1
      break
    }
    case "down": {
      const sim = devices().find((d) => d.name === simName)
      if (sim) run("xcrun", ["simctl", "shutdown", sim.udid])
      console.log("shut down")
      break
    }
    case "delete": {
      const sim = devices().find((d) => d.name === simName)
      if (sim) {
        run("xcrun", ["simctl", "shutdown", sim.udid])
        must("xcrun", ["simctl", "delete", sim.udid])
      }
      console.log("deleted")
      break
    }
    default:
      console.log(`verify sim: the "${simName}" simulator

  up                 create (if missing) and boot it
  build              build Inline Debug for it (build/verify/AppDD)
  build-driver       build the VerifyDriver UI step runner (apple/VerifyDriver)
  install            install the built app and allow notifications
  launch [args...]   launch the app
  shot [file]        screenshot
  logs [since]       app + extension unified logs (default 5m)
  drive <steps.json> [outDir]
                     run VerifyDriver steps (see scripts/verify/README.md)
  down | delete      shut down | delete the simulator`)
  }
}
