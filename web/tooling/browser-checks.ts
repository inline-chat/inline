/**
 * The browser half of web's checks, in the installed Google Chrome
 * (headless; nothing takes focus):
 *
 *   solid     the Solid binding tests in Chrome (packages/reactive, `test:chrome`),
 *   timeline  the timeline lab's 25 operations (`tooling/run-lab.ts timeline`),
 *   pages     every page with no errors or warnings (`tooling/smoke-pages.ts`),
 *   steady    nothing on screen blinking on a reload or a chat switch
 *             (`tooling/steady-check.ts`),
 *   photos    photos sent from the composer (`tooling/photo-check.ts`),
 *   storage   the storage lab: SQLite on real OPFS, two workers, an erase and a
 *             damaged file (`tooling/run-lab.ts storage`),
 *   journey   what a person does all day, in the demo (`tooling/journey-check.ts`),
 *   production  the same on a production build, with its content policy and
 *             service worker (`tooling/production-journey.ts`).
 *
 * Starts its own development server (Solid's diagnostics exist only in
 * development builds) on --port (default 8021) and stops it at the end, or
 * uses a running one with --base (Vite allows one dev server per project).
 * When a check fails, what its own server said is printed at the end.
 *
 *   bun run check:browser            # in web/; CI runs it after the unit tests
 *   bun run check:browser --only timeline,pages
 */

import { spawn } from "node:child_process"

const args = process.argv.slice(2)
const portIndex = args.indexOf("--port")
const port = Number(portIndex >= 0 ? args[portIndex + 1] : 8021)
const baseIndex = args.indexOf("--base")
const given = baseIndex >= 0 ? args[baseIndex + 1] : undefined
const base = given ?? `http://localhost:${port}`
const web = new URL("..", import.meta.url).pathname

const steps: Record<string, { label: string; command: string[]; cwd?: string }> = {
  solid: { label: "Solid binding tests in Chrome", command: ["bun", "run", "test:chrome"], cwd: `${web}packages/reactive` },
  timeline: { label: "Timeline lab", command: ["bun", "tooling/run-lab.ts", "timeline", "--base", base, "--timeout", "300"] },
  pages: { label: "Pages", command: ["bun", "tooling/smoke-pages.ts", "--base", base] },
  steady: { label: "Steady", command: ["bun", "tooling/steady-check.ts", "--base", base] },
  photos: { label: "Photos", command: ["bun", "tooling/photo-check.ts", "--base", base] },
  storage: { label: "Storage lab", command: ["bun", "tooling/run-lab.ts", "storage", "--base", base] },
  journey: { label: "Journey", command: ["bun", "tooling/journey-check.ts", "--base", base] },
  production: { label: "Journey in production", command: ["bun", "tooling/production-journey.ts", "--port", String(port + 11)] },
}
const onlyIndex = args.indexOf("--only")
const chosen = onlyIndex >= 0 ? (args[onlyIndex + 1] ?? "").split(",") : Object.keys(steps)
const unknown = chosen.filter((name) => !Object.hasOwn(steps, name))
if (unknown.length > 0) {
  console.error(`--only takes ${Object.keys(steps).join(", ")}; not "${unknown.join(", ")}".`)
  process.exit(2)
}

const run = (label: string, command: string[], cwd = web) =>
  new Promise<boolean>((resolve) => {
    console.log(`\n== ${label}`)
    const child = spawn(command[0]!, command.slice(1), { cwd, stdio: "inherit" })
    child.on("exit", (code) => resolve(code === 0))
  })

const answers = () => fetch(base).then((response) => response.ok, () => false)
// Another checkout's server on this port would be checked in place of this one.
if (!given && (await answers())) {
  console.error(`A server already answers on ${base}. Pass another --port, or check that server with --base ${base}.`)
  process.exit(1)
}

const server = given
  ? undefined
  : spawn("bunx", ["vite", "dev", "--port", String(port), "--strictPort"], {
      cwd: web,
      // Vite's notes on the dependencies it bundles: a page that never loads may wait for one.
      env: { ...process.env, DEBUG: process.env.DEBUG ?? "vite:deps" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    })
let said = ""
for (const output of [server?.stdout, server?.stderr]) output?.on("data", (chunk) => (said = `${said}${chunk}`.slice(-20_000)))
const stop = () => {
  if (!server) return
  try {
    process.kill(-server.pid!, "SIGTERM")
  } catch {
    // Already gone.
  }
}
// Stopped by hand or by a time limit: a server left behind would hold the port for the next run.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stop()
    process.exit(1)
  })
}

let ok = false
try {
  const started = Date.now()
  while (!(await answers())) {
    if (server && server.exitCode !== null) throw new Error("The development server stopped before it answered.")
    if (Date.now() - started > 60_000) throw new Error(`The development server did not answer on ${base} within 60 s.`)
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  // Warm the module graph once so the first measured page is not a cold compile.
  await fetch(`${base}/src/main.tsx`).catch(() => undefined)

  let failed = 0
  for (const name of chosen) {
    const { label, command, cwd } = steps[name]!
    if (!(await run(label, command, cwd))) failed++
  }
  ok = failed === 0
} finally {
  stop()
  if (server && !ok) console.log(`\n== The development server\n${said.trim() || "It said nothing."}`)
}
console.log(ok ? "\nBrowser checks passed." : "\nBrowser checks failed.")
process.exit(ok ? 0 : 1)
