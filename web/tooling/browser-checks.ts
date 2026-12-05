/**
 * The browser half of web's checks, in the installed Google Chrome
 * (headless; nothing takes focus):
 *
 *   1. the Solid binding tests in Chrome (packages/reactive, `test:chrome`),
 *   2. the timeline lab's 25 operations (`tooling/run-lab.ts timeline`),
 *   3. every page with no errors or warnings (`tooling/smoke-pages.ts`).
 *
 * Starts its own development server (Solid's diagnostics exist only in
 * development builds) on --port (default 8021) and stops it at the end, or
 * uses a running one with --base (Vite allows one dev server per project).
 *
 *   bun run check:browser            # in web/; CI runs it after the unit tests
 *   bun run solid-gate               # every check, before a Solid upgrade lands
 */

import { spawn } from "node:child_process"

const args = process.argv.slice(2)
const portIndex = args.indexOf("--port")
const port = Number(portIndex >= 0 ? args[portIndex + 1] : 8021)
const baseIndex = args.indexOf("--base")
const given = baseIndex >= 0 ? args[baseIndex + 1] : undefined
const base = given ?? `http://localhost:${port}`
const web = new URL("..", import.meta.url).pathname

const run = (label: string, command: string[], cwd = web) =>
  new Promise<boolean>((resolve) => {
    console.log(`\n== ${label}`)
    const child = spawn(command[0]!, command.slice(1), { cwd, stdio: "inherit" })
    child.on("exit", (code) => resolve(code === 0))
  })

const server = given
  ? undefined
  : spawn("bunx", ["vite", "dev", "--port", String(port), "--strictPort"], { cwd: web, stdio: ["ignore", "pipe", "inherit"], detached: true })
const stop = () => {
  if (!server) return
  try {
    process.kill(-server.pid!, "SIGTERM")
  } catch {
    // Already gone.
  }
}

let ok = true
try {
  const started = Date.now()
  for (;;) {
    try {
      if ((await fetch(base)).ok) break
    } catch {
      // Not listening yet.
    }
    if (Date.now() - started > 60_000) throw new Error(`The development server did not answer on ${base} within 60 s.`)
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  // Warm the module graph once so the first measured page is not a cold compile.
  await fetch(`${base}/src/main.tsx`).catch(() => undefined)

  ok = (await run("Solid binding tests in Chrome", ["bun", "run", "test:chrome"], `${web}packages/reactive`)) && ok
  ok = (await run("Timeline lab", ["bun", "tooling/run-lab.ts", "timeline", "--base", base, "--timeout", "300"])) && ok
  ok = (await run("Pages", ["bun", "tooling/smoke-pages.ts", "--base", base])) && ok
} finally {
  stop()
}
console.log(ok ? "\nBrowser checks passed." : "\nBrowser checks failed.")
process.exit(ok ? 0 : 1)
